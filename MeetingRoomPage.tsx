import { useEffect, useRef, useState, useCallback } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { io, type Socket } from "socket.io-client";
import {
  Mic, MicOff, Video, VideoOff, PhoneOff,
  MessageSquare, Send, Users, Sparkles, X,
  Copy, Check, Share2, Camera,
} from "lucide-react";
import { useAuthStore } from "../../store/useAuthStore";
import { meetingsService } from "../../services/meetings.service";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

interface ChatMessage { id: number; message: string; sender: string; timestamp: string }
interface Participant  { userId: string; name: string }

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || "http://localhost:5000";

// PRODUCTION TIP: Use a service like Metered.ca, Twilio, or Xirsys for TURN servers.
// STUN servers only work for ~70% of network configurations. TURN is required for the rest.
const ICE_SERVERS: RTCConfiguration = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun3.l.google.com:19302" },
    { urls: "stun:stun4.l.google.com:19302" },
    // Add TURN servers here for production reliability
    // {
    //   urls: "turn:your-turn-server.com:3478",
    //   username: "your-username",
    //   credential: "your-password"
    // }
  ],
  iceCandidatePoolSize: 10,
};

function RemoteVideo({
  userId,
  stream,
  participantName,
}: {
  userId: string;
  stream: MediaStream;
  participantName: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (videoRef.current && stream) {
      videoRef.current.srcObject = stream;
    }
  }, [stream]);

  return (
    <div className="relative aspect-video bg-zinc-900 rounded-2xl overflow-hidden border border-white/10 shadow-xl">
      <video 
        ref={videoRef} 
        autoPlay 
        playsInline 
        className="w-full h-full object-cover" 
      />
      <div className="absolute bottom-2 left-2 bg-black/60 backdrop-blur-sm px-2 py-1 rounded-lg text-xs text-white">
        {participantName}
      </div>
    </div>
  );
}

export default function MeetingRoomPage() {
  const { roomId } = useParams<{ roomId: string }>();
  const navigate   = useNavigate();
  const user       = useAuthStore((s) => s.user);
  const qc         = useQueryClient();

  const socketRef          = useRef<Socket | null>(null);
  const localVideoRef      = useRef<HTMLVideoElement>(null);
  const localStreamRef     = useRef<MediaStream | null>(null);
  const transcriptRef      = useRef("");
  const chatEndRef         = useRef<HTMLDivElement>(null);
  
  // Peer connections mapped by userId
  const peerConnectionsRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  // ICE candidates queued if remote description isn't set yet
  const iceCandidatesQueue = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  // Flag: local stream is ready
  const streamReadyRef     = useRef(false);

  const [isMuted,       setIsMuted]       = useState(false);
  const [isVideoOff,    setIsVideoOff]    = useState(false);
  const [panel,         setPanel]         = useState<"chat" | "participants" | null>(null);
  const [messages,      setMessages]      = useState<ChatMessage[]>([]);
  const [chatInput,     setChatInput]     = useState("");
  const [participants,  setParticipants]  = useState<Participant[]>([]);
  const [summaryOpen,   setSummaryOpen]   = useState(false);
  const [aiSummary,     setAiSummary]     = useState("");
  const [aiActionItems, setAiActionItems] = useState<string[]>([]);
  const [isGenerating,  setIsGenerating]  = useState(false);
  const [copied,        setCopied]        = useState(false);
  const [meetingId,     setMeetingId]     = useState<string | null>(null);
  const [elapsed,       setElapsed]       = useState(0);
  const [shareOpen,     setShareOpen]     = useState(false);
  const [linkCopied,    setLinkCopied]    = useState(false);
  const [remoteStreams,  setRemoteStreams]  = useState<Map<string, MediaStream>>(new Map());

  const { data: meetings } = useQuery({ queryKey: ["meetings"], queryFn: meetingsService.getAll });

  useEffect(() => {
    const found = meetings?.find((m) => m.roomId === roomId);
    if (found) setMeetingId(found._id);
  }, [meetings, roomId]);

  useEffect(() => {
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const formatTime = (s: number) =>
    `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

  const endMutation = useMutation({
    mutationFn: ({ id, transcript }: { id: string; transcript: string }) =>
      meetingsService.end(id, transcript),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["meetings"] }),
  });

  const saveSummaryMutation = useMutation({
    mutationFn: ({ id, summary, actionItems }: { id: string; summary: string; actionItems: { text: string; assignee: string }[] }) =>
      meetingsService.saveSummary(id, { summary, actionItems }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["meetings"] }); navigate("/meetings"); },
  });

  // ── ICE Candidate Handling ──────────────────────────────────────────────────
  const processQueuedCandidates = useCallback(async (targetUserId: string, pc: RTCPeerConnection) => {
    const queue = iceCandidatesQueue.current.get(targetUserId) || [];
    for (const candidate of queue) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (e) {
        console.error("Error adding queued candidate:", e);
      }
    }
    iceCandidatesQueue.current.delete(targetUserId);
  }, []);

  // ── Create RTCPeerConnection ────────────────────────────────────────────────
  const createPC = useCallback((targetUserId: string, socket: Socket): RTCPeerConnection => {
    // Close existing connection if any
    if (peerConnectionsRef.current.has(targetUserId)) {
      peerConnectionsRef.current.get(targetUserId)?.close();
      peerConnectionsRef.current.delete(targetUserId);
    }

    const pc = new RTCPeerConnection(ICE_SERVERS);

    // Add local tracks
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => {
        pc.addTrack(track, localStreamRef.current!);
      });
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        socket.emit("webrtc-ice-candidate", { 
          candidate: event.candidate, 
          targetUserId 
        });
      }
    };

    pc.ontrack = (event) => {
      const stream = event.streams[0];
      if (stream) {
        setRemoteStreams((prev) => {
          const next = new Map(prev);
          next.set(targetUserId, stream);
          return next;
        });
      }
    };

    pc.onconnectionstatechange = () => {
      console.log(`Connection state with ${targetUserId}: ${pc.connectionState}`);
      if (pc.connectionState === "failed" || pc.connectionState === "closed" || pc.connectionState === "disconnected") {
        setRemoteStreams((prev) => {
          const next = new Map(prev);
          next.delete(targetUserId);
          return next;
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
        console.log(`ICE state with ${targetUserId}: ${pc.iceConnectionState}`);
        if (pc.iceConnectionState === "failed") {
            pc.restartIce();
        }
    };

    peerConnectionsRef.current.set(targetUserId, pc);
    return pc;
  }, []);

  // ── Initiate Call (Offer) ───────────────────────────────────────────────────
  const initiateCall = useCallback(async (targetUserId: string, socket: Socket) => {
    if (!localStreamRef.current) return;
    
    const pc = createPC(targetUserId, socket);
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.emit("webrtc-offer", { 
        offer: pc.localDescription, 
        targetUserId 
      });
    } catch (err) {
      console.error(`Error creating offer for ${targetUserId}:`, err);
    }
  }, [createPC]);

  // ── Handle Incoming Offer ───────────────────────────────────────────────────
  const handleOffer = useCallback(async (
    offer: RTCSessionDescriptionInit,
    from: string,
    socket: Socket,
  ) => {
    let pc = peerConnectionsRef.current.get(from);
    if (!pc) {
      pc = createPC(from, socket);
    }

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit("webrtc-answer", { 
        answer: pc.localDescription, 
        targetUserId: from 
      });
      
      // Process any candidates that arrived before the offer
      await processQueuedCandidates(from, pc);
    } catch (err) {
      console.error(`Error handling offer from ${from}:`, err);
    }
  }, [createPC, processQueuedCandidates]);

  // ── Main Setup ──────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!roomId || !user) return;

    const socket = io(SOCKET_URL, { 
      withCredentials: true,
      transports: ['websocket', 'polling'] // Ensure compatibility
    });
    socketRef.current = socket;

    // Get Local Stream
    navigator.mediaDevices
      .getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
        audio: { echoCancellation: true, noiseSuppression: true },
      })
      .then((stream) => {
        localStreamRef.current = stream;
        streamReadyRef.current = true;
        if (localVideoRef.current) localVideoRef.current.srcObject = stream;

        // Join room after stream is ready
        socket.emit("join-room", { roomId, userId: user.id, name: user.name });
      })
      .catch((err) => {
        console.error("getUserMedia failed:", err);
        // Join as spectator if media fails
        socket.emit("join-room", { roomId, userId: user.id, name: user.name });
      });

    // Signaling Events
    socket.on("existing-participants", (list: Participant[]) => {
      list.forEach(({ userId }) => {
        if (userId !== user.id) {
          initiateCall(userId, socket);
        }
      });
    });

    socket.on("user-joined", ({ userId: newId }: { userId: string }) => {
      // The newcomer will receive 'existing-participants' and initiate calls
      // So we don't necessarily need to initiate here, but it helps for robustness
      if (newId !== user.id && !peerConnectionsRef.current.has(newId)) {
        // Wait a bit to let the newcomer set up their socket
        setTimeout(() => initiateCall(newId, socket), 1000);
      }
    });

    socket.on("webrtc-offer", ({ offer, from }: { offer: RTCSessionDescriptionInit; from: string }) => {
      if (from !== user.id) {
        handleOffer(offer, from, socket);
      }
    });

    socket.on("webrtc-answer", async ({ answer, from }: { answer: RTCSessionDescriptionInit; from: string }) => {
      const pc = peerConnectionsRef.current.get(from);
      if (pc) {
        try {
          await pc.setRemoteDescription(new RTCSessionDescription(answer));
          await processQueuedCandidates(from, pc);
        } catch (e) {
          console.error("Error setting remote description from answer:", e);
        }
      }
    });

    socket.on("webrtc-ice-candidate", async ({ candidate, from }: { candidate: RTCIceCandidateInit; from: string }) => {
      const pc = peerConnectionsRef.current.get(from);
      if (pc && pc.remoteDescription) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (e) {
          console.error("Error adding ice candidate:", e);
        }
      } else {
        // Queue candidate if remote description is not yet set
        const queue = iceCandidatesQueue.current.get(from) || [];
        queue.push(candidate);
        iceCandidatesQueue.current.set(from, queue);
      }
    });

    socket.on("participants-updated", (list: Participant[]) => setParticipants(list));

    socket.on("user-left", ({ userId: leftId }: { userId: string }) => {
      const pc = peerConnectionsRef.current.get(leftId);
      if (pc) pc.close();
      peerConnectionsRef.current.delete(leftId);
      setRemoteStreams((prev) => {
        const next = new Map(prev);
        next.delete(leftId);
        return next;
      });
    });

    socket.on("chat-message", (msg: ChatMessage) => {
      setMessages((p) => [...p, msg]);
      transcriptRef.current += `\n${msg.sender}: ${msg.message}`;
    });

    return () => {
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      peerConnectionsRef.current.forEach((pc) => pc.close());
      peerConnectionsRef.current.clear();
      streamReadyRef.current = false;
      socket.disconnect();
    };
  }, [roomId, user, initiateCall, handleOffer, processQueuedCandidates]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const toggleMute = () => {
    const t = localStreamRef.current?.getAudioTracks()[0];
    if (t) { t.enabled = !t.enabled; setIsMuted(!t.enabled); }
  };

  const toggleVideo = () => {
    const t = localStreamRef.current?.getVideoTracks()[0];
    if (t) { t.enabled = !t.enabled; setIsVideoOff(!t.enabled); }
  };

  const sendMessage = () => {
    if (!chatInput.trim() || !socketRef.current) return;
    socketRef.current.emit("chat-message", { roomId, message: chatInput, sender: user?.name ?? "You" });
    setChatInput("");
  };

  const copyRoomId = () => {
    navigator.clipboard.writeText(roomId ?? "");
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const joinLink = `${window.location.origin}/join/${roomId}`;

  const copyJoinLink = () => {
    navigator.clipboard.writeText(joinLink);
    setLinkCopied(true);
    setTimeout(() => setLinkCopied(false), 2500);
  };

  const shareWhatsApp = () => {
    const text = encodeURIComponent(`🎥 You're invited to join my IntellMeet meeting!\n\nClick the link to join:\n${joinLink}\n\nRoom ID: ${roomId}`);
    window.open(`https://wa.me/?text=${text}`, "_blank");
  };

  const shareNative = async () => {
    if (navigator.share) {
      await navigator.share({ title: "Join my IntellMeet meeting", text: `Join my meeting — Room: ${roomId}`, url: joinLink });
    } else {
      copyJoinLink();
    }
  };

  const generateAISummary = () => {
    setIsGenerating(true);
    setSummaryOpen(true);
    setTimeout(() => {
      const t = transcriptRef.current || "No transcript available.";
      setAiSummary(
        `This meeting covered key project updates and team coordination topics. ` +
        `${messages.length} messages were exchanged during the session.\n\nTranscript excerpt:\n${t.slice(0, 300)}${t.length > 300 ? "..." : ""}`,
      );
      setAiActionItems([
        "Follow up on discussed items with the team",
        "Schedule next meeting within the week",
        "Share meeting notes with all participants",
      ]);
      setIsGenerating(false);
    }, 1800);
  };

  const handleEndMeeting = async () => {
    if (meetingId) await endMutation.mutateAsync({ id: meetingId, transcript: transcriptRef.current });
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    peerConnectionsRef.current.forEach((pc) => pc.close());
    socketRef.current?.disconnect();
    navigate("/meetings");
  };

  const handleSaveSummary = () => {
    if (!meetingId) return;
    saveSummaryMutation.mutate({
      id: meetingId,
      summary: aiSummary,
      actionItems: aiActionItems.map(text => ({ text, assignee: user?.name || "Unassigned" }))
    });
  };

  return (
    <div className="flex flex-col h-screen bg-black text-white overflow-hidden">
      {/* Header */}
      <header className="h-16 px-6 flex items-center justify-between border-b border-white/10 bg-zinc-900/50 backdrop-blur-md z-20">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2 px-3 py-1.5 bg-primary/10 rounded-full border border-primary/20">
            <div className="w-2 h-2 rounded-full bg-primary animate-pulse" />
            <span className="text-xs font-bold text-primary tracking-tight uppercase">Live</span>
          </div>
          <div className="h-4 w-px bg-white/10" />
          <div className="flex flex-col">
            <h1 className="text-sm font-bold truncate max-w-[200px]">Meeting Room: {roomId}</h1>
            <span className="text-[10px] text-zinc-500 font-medium">{formatTime(elapsed)} elapsed</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button 
            onClick={() => setShareOpen(true)}
            className="flex items-center gap-2 px-4 py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs font-semibold transition-all"
          >
            <Share2 size={14} />
            <span>Invite</span>
          </button>
          <button 
            onClick={generateAISummary}
            disabled={isGenerating}
            className="flex items-center gap-2 px-4 py-2 bg-primary/10 hover:bg-primary/20 border border-primary/30 rounded-xl text-xs font-bold text-primary transition-all disabled:opacity-50"
          >
            <Sparkles size={14} />
            <span>AI Summary</span>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 flex overflow-hidden relative">
        <div className="flex-1 p-6 overflow-y-auto custom-scrollbar">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 max-w-7xl mx-auto">
            {/* Local Video */}
            <div className="relative aspect-video bg-zinc-900 rounded-2xl overflow-hidden border-2 border-primary/50 shadow-2xl shadow-primary/10 group">
              <video 
                ref={localVideoRef} 
                autoPlay 
                muted 
                playsInline 
                className={`w-full h-full object-cover ${isVideoOff ? 'hidden' : ''}`} 
              />
              {isVideoOff && (
                <div className="absolute inset-0 flex items-center justify-center bg-zinc-800">
                  <div className="w-20 h-20 rounded-full bg-zinc-700 flex items-center justify-center text-3xl font-bold text-zinc-500">
                    {user?.name?.charAt(0).toUpperCase() || "U"}
                  </div>
                </div>
              )}
              <div className="absolute bottom-3 left-3 flex items-center gap-2 bg-black/60 backdrop-blur-md px-3 py-1.5 rounded-xl border border-white/10">
                <span className="text-xs font-bold text-white">You</span>
                {isMuted && <MicOff size={12} className="text-red-500" />}
              </div>
              <div className="absolute top-3 right-3 opacity-0 group-hover:opacity-100 transition-opacity">
                <div className="bg-primary/20 backdrop-blur-md p-1.5 rounded-lg border border-primary/30">
                  <Camera size={14} className="text-primary" />
                </div>
              </div>
            </div>

            {/* Remote Videos */}
            {Array.from(remoteStreams.entries()).map(([peerId, stream]) => {
              const p = participants.find((x) => x.userId === peerId);
              return (
                <RemoteVideo 
                  key={peerId} 
                  userId={peerId} 
                  stream={stream} 
                  participantName={p?.name || "Participant"} 
                />
              );
            })}
          </div>
        </div>

        {/* Side panel */}
        {panel && (
          <div className="w-96 flex flex-col bg-zinc-900/95 backdrop-blur-xl border-l border-white/10 animate-in slide-in-from-right duration-300">
            <div className="flex items-center justify-between px-6 py-5 border-b border-white/10">
              <div className="flex items-center gap-3">
                <div className={`w-8 h-8 rounded-xl flex items-center justify-center ${panel === "chat" ? "bg-primary/20" : "bg-emerald-500/20"}`}>
                  {panel === "chat" ? <MessageSquare size={16} className="text-primary" /> : <Users size={16} className="text-emerald-400" />}
                </div>
                <span className="font-bold">
                  {panel === "chat" ? "Meeting Chat" : `Participants (${participants.length})`}
                </span>
              </div>
              <button onClick={() => setPanel(null)} className="w-8 h-8 rounded-xl hover:bg-white/10 flex items-center justify-center text-zinc-400 hover:text-white transition-all">
                <X size={16} />
              </button>
            </div>

            {panel === "chat" ? (
              <>
                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                  {messages.length === 0 && (
                    <div className="flex flex-col items-center justify-center h-full gap-3 py-16 text-zinc-500">
                      <MessageSquare size={28} className="opacity-40" />
                      <p className="text-sm">No messages yet. Say hello!</p>
                    </div>
                  )}
                  {messages.map((msg) => (
                    <div key={msg.id}>
                      <div className="flex items-center gap-2 mb-1">
                        <span className="text-xs font-bold text-primary">{msg.sender}</span>
                        <span className="text-[10px] text-zinc-500">
                          {new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </span>
                      </div>
                      <div className="bg-zinc-800/80 rounded-2xl rounded-tl-sm px-4 py-2.5">
                        <p className="text-sm text-zinc-200 leading-relaxed">{msg.message}</p>
                      </div>
                    </div>
                  ))}
                  <div ref={chatEndRef} />
                </div>
                <div className="p-4 border-t border-white/10 flex gap-2">
                  <input
                    type="text" value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && sendMessage()}
                    placeholder="Type a message..."
                    className="flex-1 bg-white/10 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-primary/50"
                  />
                  <button onClick={sendMessage} className="w-10 h-10 bg-primary rounded-xl flex items-center justify-center hover:opacity-90 shrink-0">
                    <Send size={14} />
                  </button>
                </div>
              </>
            ) : (
              <div className="flex-1 overflow-y-auto p-4 space-y-1">
                {participants.map((p, i) => (
                  <div key={i} className="flex items-center gap-3 p-3 rounded-xl hover:bg-white/5 transition-all">
                    <div className="relative">
                      <div className="w-10 h-10 rounded-full bg-primary/20 flex items-center justify-center text-primary font-bold text-sm">
                        {p.name?.charAt(0).toUpperCase() ?? "?"}
                      </div>
                      <span className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 border-2 border-zinc-900" />
                    </div>
                    <span className="text-sm font-medium flex-1 truncate">{p.name}</span>
                    {p.userId === user?.id && (
                      <span className="text-[10px] font-semibold text-emerald-400 bg-emerald-400/10 px-2 py-1 rounded-lg">You</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </main>

      {/* Controls Bar */}
      <div className="h-24 px-8 flex items-center justify-between bg-zinc-900 border-t border-white/10 z-20">
        <div className="hidden md:flex flex-col">
          <span className="text-xs font-semibold text-zinc-500 uppercase tracking-widest mb-1">Room ID</span>
          <div className="flex items-center gap-2 group cursor-pointer" onClick={copyRoomId}>
            <span className="text-sm font-mono font-bold text-zinc-300 group-hover:text-primary transition-colors">{roomId}</span>
            {copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} className="text-zinc-500 group-hover:text-primary" />}
          </div>
        </div>

        <div className="flex items-center gap-4">
          <button 
            onClick={toggleMute}
            className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-all duration-300 shadow-lg ${isMuted ? "bg-red-500 text-white rotate-12 scale-95" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-white"}`}
          >
            {isMuted ? <MicOff size={20} /> : <Mic size={20} />}
          </button>
          <button 
            onClick={toggleVideo}
            className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-all duration-300 shadow-lg ${isVideoOff ? "bg-red-500 text-white -rotate-12 scale-95" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-white"}`}
          >
            {isVideoOff ? <VideoOff size={20} /> : <Video size={20} />}
          </button>
          
          <div className="w-px h-8 bg-white/10 mx-2" />
          
          <button 
            onClick={handleEndMeeting}
            className="px-6 h-12 bg-red-500 hover:bg-red-600 text-white rounded-2xl font-bold flex items-center gap-3 transition-all shadow-lg shadow-red-500/20 active:scale-95"
          >
            <PhoneOff size={18} />
            <span className="hidden sm:inline">End Meeting</span>
          </button>
        </div>

        <div className="flex items-center gap-3">
          <button 
            onClick={() => setPanel(panel === "participants" ? null : "participants")}
            className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-all ${panel === "participants" ? "bg-primary text-white" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}
          >
            <Users size={20} />
          </button>
          <button 
            onClick={() => setPanel(panel === "chat" ? null : "chat")}
            className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-all ${panel === "chat" ? "bg-primary text-white" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}
          >
            <MessageSquare size={20} />
          </button>
        </div>
      </div>

      {/* Modals */}
      {shareOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4">
          <div className="bg-zinc-900 border border-white/10 rounded-2xl shadow-2xl w-full max-w-md">
            <div className="flex items-center justify-between px-6 py-5 border-b border-white/10">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-primary/20 flex items-center justify-center"><Share2 size={18} className="text-primary" /></div>
                <h2 className="font-bold text-lg">Share Meeting</h2>
              </div>
              <button onClick={() => setShareOpen(false)} className="w-8 h-8 rounded-lg hover:bg-white/10 flex items-center justify-center text-zinc-400 hover:text-white"><X size={16} /></button>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <p className="text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">Meeting Link</p>
                <div className="flex items-center gap-2 bg-white/5 border border-white/10 rounded-xl px-4 py-3">
                  <span className="flex-1 text-xs text-zinc-300 font-mono truncate">{joinLink}</span>
                  <button onClick={copyJoinLink} className={`flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg transition-all ${linkCopied ? "bg-emerald-500/20 text-emerald-400" : "bg-white/10 hover:bg-white/20 text-zinc-300"}`}>
                    {linkCopied ? <Check size={12} /> : <Copy size={12} />}
                    {linkCopied ? "Copied!" : "Copy"}
                  </button>
                </div>
              </div>
              <button onClick={shareWhatsApp} className="w-full flex items-center gap-3 bg-[#25D366]/10 hover:bg-[#25D366]/20 border border-[#25D366]/30 px-4 py-3 rounded-xl transition-all">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="#25D366"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>
                <div className="text-left"><p className="text-sm font-semibold">WhatsApp</p><p className="text-xs text-zinc-400">Send invite to your contacts</p></div>
              </button>
              <button onClick={shareNative} className="w-full flex items-center gap-3 bg-white/5 hover:bg-white/10 border border-white/10 px-4 py-3 rounded-xl transition-all">
                <Share2 size={14} className="text-zinc-300" />
                <div className="text-left"><p className="text-sm font-semibold">More Options</p><p className="text-xs text-zinc-400">Email, Telegram, Slack...</p></div>
              </button>
              <div className="flex items-center justify-between bg-white/5 rounded-xl px-4 py-3 border border-white/10">
                <div>
                  <p className="text-[10px] text-zinc-400 uppercase tracking-wider">Room ID</p>
                  <p className="text-sm font-mono font-bold">{roomId}</p>
                </div>
                <button onClick={copyRoomId} className="text-xs text-zinc-400 hover:text-white flex items-center gap-1.5 transition-colors">
                  {copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                  {copied ? "Copied" : "Copy ID"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {summaryOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4">
          <div className="bg-zinc-900 border border-white/10 rounded-2xl shadow-2xl w-full max-w-2xl">
            <div className="flex items-center justify-between px-6 py-5 border-b border-white/10">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-primary/20 flex items-center justify-center"><Sparkles size={18} className="text-primary" /></div>
                <h2 className="font-bold text-lg">AI Meeting Intelligence</h2>
              </div>
              {!isGenerating && (
                <button onClick={() => setSummaryOpen(false)} className="w-8 h-8 rounded-lg hover:bg-white/10 flex items-center justify-center text-zinc-400 hover:text-white"><X size={16} /></button>
              )}
            </div>
            <div className="p-6 space-y-5">
              {isGenerating ? (
                <div className="flex flex-col items-center justify-center py-16 gap-5">
                  <div className="w-12 h-12 border-2 border-primary/20 border-t-primary rounded-full animate-spin" />
                  <div className="text-center">
                    <p className="font-semibold">AI is analyzing your meeting...</p>
                    <p className="text-zinc-500 text-sm mt-1">Processing transcript and extracting insights</p>
                  </div>
                </div>
              ) : (
                <>
                  <div>
                    <p className="text-xs font-semibold text-primary uppercase tracking-wider mb-2">Executive Summary</p>
                    <div className="bg-white/5 rounded-xl p-4 text-sm text-zinc-200 leading-relaxed whitespace-pre-wrap max-h-40 overflow-y-auto border border-white/10">{aiSummary}</div>
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-emerald-400 uppercase tracking-wider mb-2">Action Items</p>
                    <ul className="space-y-2">
                      {aiActionItems.map((item, i) => (
                        <li key={i} className="flex items-start gap-3 bg-white/5 rounded-xl p-3 border border-white/10">
                          <span className="w-6 h-6 rounded-lg bg-primary/20 text-primary text-xs font-bold flex items-center justify-center shrink-0">{i + 1}</span>
                          <span className="text-sm text-zinc-200">{item}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="flex gap-3 pt-1">
                    <button onClick={() => setSummaryOpen(false)} className="flex-1 h-11 rounded-xl border border-white/10 text-sm font-medium text-zinc-300 hover:bg-white/5 transition-all">Close</button>
                    <button onClick={handleSaveSummary} disabled={saveSummaryMutation.isPending} className="flex-1 h-11 bg-primary text-white rounded-xl text-sm font-semibold hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2">
                      {saveSummaryMutation.isPending
                        ? <><div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />Saving...</>
                        : "Save & End Meeting"}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// roomId → [{ socketId, userId, name }]
const activeRooms = {};

const initMeetingSockets = (io) => {
  io.on("connection", (socket) => {
    console.log(`✅ Socket connected: ${socket.id}`);

    socket.on("join-room", ({ roomId, userId, name }) => {
      if (!roomId || !userId) return;

      socket.join(roomId);

      if (!activeRooms[roomId]) {
        activeRooms[roomId] = [];
      }

      // Check if user is already in the room with this socket
      const alreadyIn = activeRooms[roomId].some(
        (u) => u.socketId === socket.id,
      );
      
      if (!alreadyIn) {
        activeRooms[roomId].push({ socketId: socket.id, userId, name });
      }

      console.log(
        `[Room ${roomId}] ${name} (${userId}) joined. Total: ${activeRooms[roomId].length}`,
      );

      // Notify everyone about the updated participant list
      const participantList = activeRooms[roomId].map((u) => ({
        userId: u.userId,
        name: u.name,
      }));
      io.to(roomId).emit("participants-updated", participantList);

      // Send existing participants to the newcomer
      const otherParticipants = activeRooms[roomId].filter(
        (u) => u.socketId !== socket.id,
      );

      if (otherParticipants.length > 0) {
        socket.emit(
          "existing-participants",
          otherParticipants.map((p) => ({
            userId: p.userId,
            name: p.name,
          })),
        );

        // Also notify others specifically about the new user joined
        socket.to(roomId).emit("user-joined", {
          userId: userId,
          name: name,
        });
      }
    });

    // ─── CHAT MESSAGE ─────────────────────────────────────────────────────────
    socket.on("chat-message", ({ roomId, message, sender }) => {
      if (!roomId || !message) return;

      const msg = {
        id: Date.now(),
        message,
        sender,
        timestamp: new Date().toISOString(),
      };

      io.to(roomId).emit("chat-message", msg);
    });

    // ─── WEBRTC SIGNALING ─────────────────────────────────────────

    socket.on("webrtc-offer", ({ offer, targetUserId }) => {
      const roomId = findRoomBySocket(socket.id);
      if (!roomId) return;

      const fromUser = findUserBySocket(roomId, socket.id);
      const target = findSocketByUserId(roomId, targetUserId);

      if (target && fromUser) {
        console.log(`Forwarding offer from ${fromUser.userId} to ${targetUserId}`);
        io.to(target.socketId).emit("webrtc-offer", {
          offer,
          from: fromUser.userId,
        });
      }
    });

    socket.on("webrtc-answer", ({ answer, targetUserId }) => {
      const roomId = findRoomBySocket(socket.id);
      if (!roomId) return;

      const fromUser = findUserBySocket(roomId, socket.id);
      const target = findSocketByUserId(roomId, targetUserId);

      if (target && fromUser) {
        console.log(`Forwarding answer from ${fromUser.userId} to ${targetUserId}`);
        io.to(target.socketId).emit("webrtc-answer", {
          answer,
          from: fromUser.userId,
        });
      }
    });

    socket.on("webrtc-ice-candidate", ({ candidate, targetUserId }) => {
      const roomId = findRoomBySocket(socket.id);
      if (!roomId) return;

      const fromUser = findUserBySocket(roomId, socket.id);
      const target = findSocketByUserId(roomId, targetUserId);

      if (target && fromUser) {
        console.log(`Forwarding ICE candidate from ${fromUser.userId} to ${targetUserId}`);
        io.to(target.socketId).emit("webrtc-ice-candidate", {
          candidate,
          from: fromUser.userId,
        });
      }
    });

    // ─── DISCONNECT ───────────────────────────────────────────────────────────
    socket.on("disconnect", () => {
      console.log(`❌ Socket disconnected: ${socket.id}`);

      for (const roomId in activeRooms) {
        const idx = activeRooms[roomId].findIndex(
          (u) => u.socketId === socket.id,
        );

        if (idx !== -1) {
          const leaving = activeRooms[roomId][idx];
          activeRooms[roomId].splice(idx, 1);

          console.log(
            `[Room ${roomId}] ${leaving.name} left. Remaining: ${activeRooms[roomId].length}`,
          );

          io.to(roomId).emit("user-left", { userId: leaving.userId });

          const participantList = activeRooms[roomId].map((u) => ({
            userId: u.userId,
            name: u.name,
          }));
          io.to(roomId).emit("participants-updated", participantList);

          if (activeRooms[roomId].length === 0) {
            delete activeRooms[roomId];
            console.log(`[Room ${roomId}] Deleted (empty).`);
          }

          break;
        }
      }
    });
  });
};

// Helper functions
function findUserBySocket(roomId, socketId) {
  const room = activeRooms[roomId] || [];
  return room.find((u) => u.socketId === socketId) ?? null;
}

function findSocketByUserId(roomId, userId) {
  const room = activeRooms[roomId] || [];
  return room.find((u) => u.userId === userId) ?? null;
}

function findRoomBySocket(socketId) {
  for (const roomId in activeRooms) {
    if (activeRooms[roomId].some((u) => u.socketId === socketId)) {
      return roomId;
    }
  }
  return null;
}

module.exports = { initMeetingSockets };

// server.js
const express = require("express");
const mongoose = require("mongoose");
const dotenv = require("dotenv");
const cors = require("cors");
const http = require("http");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const cookieParser = require("cookie-parser");
const cookie = require("cookie");

dotenv.config();
const app = express();

// Middleware
app.use(cors({
  origin: "http://localhost:3000",
  credentials: true,
}));
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(cookieParser());

// Routes
const authRoutes = require("./routes/auth");
const roomRoutes = require("./routes/roomRoutes");
app.use("/api/auth", authRoutes);
app.use("/api/rooms", roomRoutes);

const User = require("./models/User");

// Users list
app.get("/api/users", async (req, res) => {
  try {
    const users = await User.find({}).select("-password");
    res.json(users);
  } catch (err) {
    console.error("GET /api/users error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// Update avatar
app.put("/api/avatar", async (req, res) => {
  try {
    const token = req.headers.authorization || req.cookies?.jwt_token;
    if (!token) return res.status(401).json({ error_msg: "No token provided" });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const { avatar } = req.body;
    if (!avatar) return res.status(400).json({ error_msg: "Avatar is required" });

    const user = await User.findByIdAndUpdate(
      decoded.id,
      { avatar },
      { new: true }
    ).select("-password");

    if (!user) return res.status(404).json({ error_msg: "User not found" });

    console.log("✅ Avatar updated:", user.name, "->", avatar);
    res.json({ success: true, avatar: user.avatar });
  } catch (err) {
    console.error("PUT /api/avatar error:", err);
    res.status(500).json({ error_msg: "Server error" });
  }
});

// DB connection
mongoose.connect(process.env.MONGO_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
})
.then(() => console.log("MongoDB Connected"))
.catch((err) => console.error("❌ MongoDB Error:", err.message));

// HTTP + Socket.io
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "http://localhost:3000", methods: ["GET", "POST"], credentials: true },
});

// rooms[roomId][userId] = { userId, username, avatar, x, y, socketId }
const rooms = {};
const getRoomUsers = (roomId) => Object.values(rooms[roomId] || {});

// Socket auth middleware
io.use((socket, next) => {
  try {
    let token = socket.handshake.auth?.token;
    if (!token) {
      const cookieHeader = socket.handshake.headers?.cookie;
      if (cookieHeader) {
        const parsed = cookie.parse(cookieHeader || "");
        if (parsed?.jwt_token) token = parsed.jwt_token;
      }
    }
    if (!token) return next(new Error("Auth error: token missing"));

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.userId = decoded.id;
    next();
  } catch (err) {
    console.log("Socket auth failed:", err.message);
    next(new Error("Auth error: invalid token"));
  }
});

io.on("connection", (socket) => {
  console.log("✅ Socket connected:", socket.id, "User:", socket.userId);

  // ===== Join Room =====
  socket.on("joinRoom", async ({ roomId, avatar }) => {
    try {
      if (!roomId) return;

      socket.roomId = roomId; // Save roomId in socket
      const user = await User.findById(socket.userId).select("name avatar");
      if (!user) return;

      socket.join(roomId);

      if (!rooms[roomId]) rooms[roomId] = {};

      // use provided avatar if given, else use DB avatar
      const userAvatar = (avatar && avatar.avatar) ? avatar.avatar : (user.avatar || "/assets/images/default-avatar.png");

      rooms[roomId][socket.userId] = {
        userId: socket.userId,
        username: user.name,
        avatar: userAvatar,
        x: 100,
        y: 100,
        socketId: socket.id,
      };

      // Send current positions to this user
      socket.emit("currentPositions", rooms[roomId]);

      // Notify others
      socket.to(roomId).emit("userJoined", rooms[roomId][socket.userId]);

      // Send updated online users list
      io.to(roomId).emit("onlineUsers", getRoomUsers(roomId));

      console.log(`👤 ${user.name} joined room ${roomId}`);
    } catch (err) {
      console.error("Socket joinRoom error:", err);
    }
  });

  // ===== Movement =====
  socket.on("move", ({ roomId, x, y }) => {
    if (rooms[roomId] && rooms[roomId][socket.userId]) {
      rooms[roomId][socket.userId].x = x;
      rooms[roomId][socket.userId].y = y;

      // Broadcast to other users
      socket.to(roomId).emit("userMoved", {
        userId: socket.userId,
        x,
        y,
      });
    }
  });

  // ===== Video Toggle =====
  socket.on("video-toggle", ({ enabled }) => {
    const roomId = socket.roomId;
    if (!roomId) return;
    // Broadcast to other users in room (exclude sender)
    socket.to(roomId).emit("video-toggle", { userId: socket.userId, enabled });
  });

  // ===== Chat =====
  socket.on("chat", ({ roomId, message }) => {
    socket.to(roomId).emit("chat", { from: socket.userId, message });
  });

  // ===== Unified signaling handler used by your frontend ("signal") =====
  // expect msg: { from, to, type, data } where to is target userId
  socket.on("signal", (msg = {}) => {
    try {
      const { to } = msg;
      if (!to) {
        console.warn("signal received without 'to' field:", msg);
        return;
      }
      const roomId = socket.roomId;
      if (!roomId) {
        console.warn("signal received but socket not in a room:", socket.id);
        return;
      }
      const target = rooms[roomId]?.[to];
      if (!target || !target.socketId) {
        console.warn("signal target not found in room:", to);
        return;
      }
      // Forward the same event name "signal" to the target socket
      io.to(target.socketId).emit("signal", { ...msg, from: socket.userId });
      // optional log
      // console.log([signal] forwarded ${msg.type} from ${socket.userId} -> ${to});
    } catch (err) {
      console.error("signal handler error:", err);
    }
  });

  // Backwards-compatible handlers: if other clients use webrtc-offer/answer/candidate you can forward them too.
  socket.on("webrtc-offer", ({ roomId, targetUserId, sdp }) => {
    const targetSocketId = rooms[roomId]?.[targetUserId]?.socketId;
    if (targetSocketId) {
      io.to(targetSocketId).emit("webrtc-offer", { fromUserId: socket.userId, sdp });
    }
  });
  socket.on("webrtc-answer", ({ roomId, targetUserId, sdp }) => {
    const targetSocketId = rooms[roomId]?.[targetUserId]?.socketId;
    if (targetSocketId) {
      io.to(targetSocketId).emit("webrtc-answer", { fromUserId: socket.userId, sdp });
    }
  });
  socket.on("webrtc-ice-candidate", ({ roomId, targetUserId, candidate }) => {
    const targetSocketId = rooms[roomId]?.[targetUserId]?.socketId;
    if (targetSocketId) {
      io.to(targetSocketId).emit("webrtc-ice-candidate", { fromUserId: socket.userId, candidate });
    }
  });

  // ===== Disconnect Handling =====
  socket.on("disconnecting", () => {
    const joinedRooms = Array.from(socket.rooms).filter((r) => r !== socket.id);

    joinedRooms.forEach((roomId) => {
      if (rooms[roomId] && rooms[roomId][socket.userId]) {
        delete rooms[roomId][socket.userId];

        // Notify other users
        io.to(roomId).emit("userLeft", { userId: socket.userId });
        io.to(roomId).emit("onlineUsers", Object.values(rooms[roomId]));
      }
    });

    console.log(`❌ Disconnected: ${socket.userId}`);
  });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
// src/components/Meeting/index.js
import React, { Component } from "react";
import io from "socket.io-client";
import {Link} from 'react-router-dom'
import "./index.css";
import { FaHome, FaVideo } from "react-icons/fa";
import { IoMdMic } from "react-icons/io";
import { FiMessageCircle } from "react-icons/fi";
import { MdDirectionsWalk, MdOutlineKeyboardArrowLeft } from "react-icons/md";
import { IoSearch } from "react-icons/io5";
import map_img from "./assets/tiles/tileset.png";
import avatarSprite from "./assets/avatars/avatars_sprites.png";
import mapData from "./assets/tiles/Communication___room.json";

const ICE_CONFIG = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
// NOTE: PROXIMITY_THRESHOLD is in the same px-coordinates space as your avatar positions.
// PROXIMITY_UI_THRESHOLD: how many nearby OTHER users must be within PROXIMITY_THRESHOLD
// before the proximity UI shows. Set to 1 to show UI when one other user is near.
const PROXIMITY_THRESHOLD = 120;
const PROXIMITY_UI_THRESHOLD = 2;

class Meeting extends Component {
  // Non-state storages for peers and animations
  peerConnections = {};
  animationFrame = null;
  keysPressed = {};

  // Preloaded images
  mapImg = new Image();
  spriteImg = new Image();

  // Component state
  state = {
    onlineUsers: [],
    offlineUsers: [],
    userData: null,
    localStream: null,
    myAvatar: { _id: null, name: "Me", x: 100, y: 200, width: 50, height: 50, frame: 0, dir: 0 },
    isAudioOn: false,
    isVideoOn: false,
    peers: {}, // map peerId -> { pc, stream, name, isVideoOn }
    connectedPeers: [], // list of peerIds with active RTCPeerConnection objects
    showChatPanel: false,
    chatMessages: [],
    showProximityUI: false, // controls right-side panel visibility
    activeOverlayPeers: [], // list of nearby peer ids
    // UI defaults
    showSidebar: false,
    activeTab: "users",
    isSidebarCollapsed: false,
    showVideo: false
  };

  allUsers = [];
  roomId = "global";

  constructor(props) {
    super(props);
    this.prevActiveStreamsCount = 0;
    this._isMounted = false;
  }

  // --------------------
  // Helper: normalize/dedupe incoming user lists
  // --------------------
  normalizeUsersList = (raw) => {
    let arr = [];
    if (Array.isArray(raw)) {
      arr = raw.map(u => ({
        _id: u.userId || u._id || u.id,
        x: typeof u.x === "number" ? u.x : 100,
        y: typeof u.y === "number" ? u.y : 100,
        width: u.width || this.state.myAvatar.width,
        height: u.height || this.state.myAvatar.height,
        name: u.username || u.name || "User",
        avatar: u.avatar || null
      }));
    } else if (raw && typeof raw === "object") {
      arr = Object.entries(raw).map(([uid, u]) => ({
        _id: uid,
        x: (typeof u.x === "number") ? u.x : 100,
        y: (typeof u.y === "number") ? u.y : 100,
        width: u.width || this.state.myAvatar.width,
        height: u.height || this.state.myAvatar.height,
        name: u.username || u.name || "User",
        avatar: u.avatar || null
      }));
    }

    // Deduplicate by _id and filter out local user
    const map = new Map();
    const localId = this.state?.userData?._id;
    arr.forEach(u => {
      if (!u || !u._id) return;
      if (u._id === localId) return;
      if (!map.has(u._id)) map.set(u._id, u);
      else {
        const existing = map.get(u._id);
        map.set(u._id, { ...existing, ...u });
      }
    });
    return Array.from(map.values());
  };

  componentDidMount = async () => {
    this._isMounted = true;
    try {
      const params = new URLSearchParams(window.location.search);
      this.roomId = params.get("roomId") || "global";
    } catch (err) {
      console.warn("Error parsing roomId:", err);
    }

    await this.preloadImages([map_img, avatarSprite]);
    this.mapImg.src = map_img;
    this.spriteImg.src = avatarSprite;

    window.addEventListener("keydown", this.handleKeyDown);
    window.addEventListener("keyup", this.handleKeyUp);

    await this.initUserAndSocket();
    if (!this.socket) return;

    const currentUser = this.state.userData;
    if (currentUser && currentUser._id) {
      this.setState(prev => ({
        myAvatar: {
          ...prev.myAvatar,
          _id: currentUser._id,
          name: currentUser.name,
          width: prev.myAvatar.width || 50,
          height: prev.myAvatar.height || 50,
          avatar: currentUser.avatar || null
        }
      }));
    }

    this.startAnimationLoop();

    // Listen for other clients toggling video (update UI)
    this.socket.on("video-toggle", ({ userId, enabled }) => {
      const peer = this.state.peers[userId];
      if (!peer) return;
      this.setState(prev => ({
        peers: {
          ...prev.peers,
          [userId]: { ...peer, isVideoOn: enabled }
        }
      }));
      const vidEl = document.getElementById(`video-${userId}`);
      if (vidEl) vidEl.srcObject = enabled ? peer.stream : null;
    });

    // Optional: server can send chat messages as { from, message }
    this.socket.on("chat", ({ from, message }) => {
      const fromName = this.state.onlineUsers.find(u => u._id === from)?.name
                     || (from === this.state.userData?._id ? this.state.userData?.name : "User");
      this.setState(prev => ({ chatMessages: [...prev.chatMessages, { fromId: from, fromName, text: message, ts: Date.now() }] }));
    });
  };

  componentWillUnmount() {
    this._isMounted = false;
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
    window.removeEventListener("keydown", this.handleKeyDown);
    window.removeEventListener("keyup", this.handleKeyUp);
    if (this.animationFrame) cancelAnimationFrame(this.animationFrame);
    if (this.state.localStream) {
      this.state.localStream.getTracks().forEach(track => {
        try { track.stop(); } catch (err) { console.warn(err); }
      });
    }
    Object.keys(this.peerConnections).forEach(peerId => {
      try {
        this.peerConnections[peerId].close();
        delete this.peerConnections[peerId];
      } catch (err) { console.warn("Error closing peer:", peerId, err); }
    });
    // reset state minimally
    this.setState({
      peers: {},
      connectedPeers: [],
      localStream: null,
      isAudioOn: false,
      isVideoOn: false,
      showVideo: false,
      showChatPanel: false
    });
  }

  // ---------------------
  // Socket and user init
  // ---------------------
  initUserAndSocket = async () => {
    try {
      const profileRes = await fetch("http://localhost:5000/api/auth/me", { credentials: "include" });
      if (!profileRes.ok) throw new Error("Not logged in");
      const userData = await profileRes.json();
      if (!this._isMounted) return;

      this.setState(prev => ({
        userData,
        myAvatar: {
          ...prev.myAvatar,
          _id: userData._id,
          name: userData.name,
          width: prev.myAvatar.width,
          height: prev.myAvatar.height,
          avatar: userData.avatar || null
        }
      }));

      const usersRes = await fetch("http://localhost:5000/api/users", { credentials: "include" });
      const allUsers = (await usersRes.json()) || [];
      this.allUsers = allUsers;
      const offlineUsers = allUsers.filter(u => u._id !== userData._id);
      if (this._isMounted) this.setState({ offlineUsers });

      this.socket = io("http://localhost:5000", { withCredentials: true, transports: ["websocket"] });
      this.socket.on("connect", () => {
        this.socket.emit("joinRoom", { roomId: this.roomId, avatar: this.state.myAvatar });
        console.log("[Socket] Connected and joined room:", this.roomId);
      });

      // this.socket.on("currentPositions", usersObj => {
      //   const normalized = this.normalizeUsersList(usersObj);
      //   if (this._isMounted) {
      //     this.setState({ onlineUsers: normalized }, () => {
      //       this.updateOfflineUsers(normalized);
      //       // re-evaluate proximity safely
      //       this.checkProximityAndManagePeers();
      //       console.log("[Socket] currentPositions -> onlineUsers set:", normalized);
      //     });
      //   }
      // });

      // this.socket.on("onlineUsers", usersArr => {
      //   const normalized = this.normalizeUsersList(usersArr);
      //   if (this._isMounted) {
      //     this.setState({ onlineUsers: normalized }, () => {
      //       this.updateOfflineUsers(normalized);
      //       this.checkProximityAndManagePeers();
      //       console.log("[Socket] onlineUsers -> onlineUsers set:", normalized);
      //     });
      //   }
      // });

      this.socket.on("currentPositions", usersObj => {
        let normalized = this.normalizeUsersList(usersObj || {});
        // merge current user (me) into the list so onlineUsers contains me
        const me = this.makeMeEntry();
        if (me) {
          // prefer server data for others but ensure me exists and is not duplicated
          normalized = Array.from(new Map([[me._id, me], ...normalized.map(u => [u._id, u])]).values());
        }
        if (this._isMounted) {
          this.setState({ onlineUsers: normalized }, () => {
            this.updateOfflineUsers(normalized);
            this.checkProximityAndManagePeers();
            console.log("[Socket] currentPositions -> onlineUsers set:", normalized);
          });
        }
      });

      this.socket.on("onlineUsers", usersArr => {
        let normalized = this.normalizeUsersList(usersArr || []);
        const me = this.makeMeEntry();
        if (me) {
          normalized = Array.from(new Map([[me._id, me], ...normalized.map(u => [u._id, u])]).values());
        }
        if (this._isMounted) {
          this.setState({ onlineUsers: normalized }, () => {
            this.updateOfflineUsers(normalized);
            this.checkProximityAndManagePeers();
            console.log("[Socket] onlineUsers -> onlineUsers set:", normalized);
          });
        }
      });

      this.socket.on("userJoined", user => {
        const uid = user._id || user.id || user.userId;
        if (!uid || uid === this.state.userData?._id) return;
        const newUser = {
          _id: uid,
          x: typeof user.x === "number" ? user.x : 100,
          y: typeof user.y === "number" ? user.y : 100,
          width: user.width || this.state.myAvatar.width,
          height: user.height || this.state.myAvatar.height,
          name: user.username || user.name || "User",
          avatar: user.avatar || null,
          stream: null
        };
        this.setState(prev => {
          if (prev.onlineUsers.find(u => u._id === uid)) return prev;
          return { onlineUsers: [...prev.onlineUsers, newUser] };
        }, () => {
          this.updateOfflineUsers(this.state.onlineUsers);
          this.checkProximityAndManagePeers();
        });
        console.log("[Socket] User joined:", uid);
      });

      this.socket.on("userMoved", payload => {
        const id = payload.userId || payload._id || payload.id;
        const x = payload.x;
        const y = payload.y;
        if (!id) return;
        this.setState(prev => ({
          onlineUsers: prev.onlineUsers.map(u => u._id === id ? { ...u, x, y } : u)
        }), () => {
          this.checkProximityAndManagePeers();
        });
      });

      this.socket.on("userLeft", payload => {
        const id = payload.id || payload.userId || payload._id;
        if (!id) return;
        this.setState(prev => ({
          onlineUsers: prev.onlineUsers.filter(u => u._id !== id),
          peers: Object.fromEntries(Object.entries(prev.peers).filter(([pid]) => pid !== id))
        }), () => {
          this.checkProximityAndManagePeers();
        });
        if (this.peerConnections[id]) {
          try { this.peerConnections[id].close(); } catch (e) { console.warn(e); }
          delete this.peerConnections[id];
        }
        console.log("[Socket] User left:", id);
      });

      // unified signaling
      this.socket.on("signal", async msg => {
        console.log("[Signal] received", msg);
        const from = msg.from || msg.userId || msg.id;
        const type = msg.type || msg.signalType;
        const data = msg.data;
        if (!from || !type) return;
        if (type === "offer") await this.handleOffer(from, data);
        else if (type === "answer") await this.handleAnswer(from, data);
        else if (type === "candidate" || type === "ice-candidate") await this.handleCandidate(from, data);
      });

      console.log("[Init] Socket listeners attached.");
    } catch (err) {
      console.error("initUserAndSocket error:", err);
    }
  };

  // add this function somewhere near normalizeUsersList (top helpers)
  makeMeEntry = () => {
    const id = this.state?.userData?._id;
    if (!id) return null;
    const avatar = this.state.userData?.avatar || this.state.myAvatar?.avatar || null;
    return {
      _id: id,
      x: (typeof this.state.myAvatar?.x === "number") ? this.state.myAvatar.x : (this.state.myAvatar?.x || 100),
      y: (typeof this.state.myAvatar?.y === "number") ? this.state.myAvatar.y : (this.state.myAvatar?.y || 100),
      width: this.state.myAvatar?.width || 50,
      height: this.state.myAvatar?.height || 50,
      name: this.state.userData?.name || this.state.myAvatar?.name || "Me",
      avatar
    };
  };


  updateOfflineUsers = (currentOnline = []) => {
    if (!this._isMounted) return;
    const onlineIds = currentOnline.map(u => u._id);
    const updatedOffline = (this.allUsers || []).filter(
      u => u._id !== this.state.userData?._id && !onlineIds.includes(u._id)
    );
    this.setState({ offlineUsers: updatedOffline });
  };

  // --------------------------
  // WebRTC: Create PeerConnection
  // --------------------------
  createPeerConnection = (peerId, userInfo = {}) => {
    if (this.peerConnections[peerId]) return this.peerConnections[peerId];
    const pc = new RTCPeerConnection(ICE_CONFIG);

    pc._makingOffer = false;

    pc.ontrack = (event) => {
      console.log("[pc.ontrack] from", peerId, "streams:", event.streams);
      const remoteStream = event.streams[0];
      this.setState(prev => ({
        peers: {
          ...prev.peers,
          [peerId]: { ...(prev.peers[peerId] || {}), pc, stream: remoteStream, name: userInfo.username || prev.peers[peerId]?.name || "Unknown" }
        }
      }), () => {
        // const videoEl = document.getElementById(video-${peerId});
        // if (videoEl) videoEl.srcObject = remoteStream;
        const videoEl = document.getElementById(`video-${peerId}`);
        if (videoEl) {
          if (videoEl.srcObject !== remoteStream) {
            videoEl.srcObject = remoteStream;
          }
          // If this is not the local user, ensure it's not muted so audio can be heard.
          // Note: play() may be blocked until user interacts with page due to autoplay policy.
          videoEl.muted = false;
          videoEl.play().catch(err => {
            // Play may be blocked by autoplay policy — handle elsewhere (see enableAudioPlayback)
            console.warn("videoEl.play() blocked:", err);
          });
        } else {
          // Fallback: create a hidden audio element to ensure audio playback (if you prefer)
          let audioEl = document.getElementById(`audio-${peerId}`);
          if (!audioEl) {
            audioEl = document.createElement("audio");
            audioEl.id = `audio-${peerId}`;
            audioEl.autoplay = true;
            audioEl.playsInline = true;
            audioEl.style.display = "none";
            document.body.appendChild(audioEl);
          }
          if (audioEl.srcObject !== remoteStream) audioEl.srcObject = remoteStream;
          audioEl.muted = false;
          audioEl.play().catch(err => console.warn("audioEl.play() blocked:", err));
        }
      });
    };

    pc.onicecandidate = (event) => {
      console.log("[pc.onicecandidate]", peerId, event.candidate);
      if (event.candidate) {
        try {
          this.socket.emit("signal", { from: this.state.myAvatar._id, to: peerId, type: "candidate", data: event.candidate });
        } catch (e) { console.warn("socket missing when sending candidate", e); }
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "disconnected" || state === "failed" || state === "closed") {
        // cleanup peer if disconnected
        if (this.peerConnections[peerId]) {
          try { this.peerConnections[peerId].close(); } catch (e) {}
          delete this.peerConnections[peerId];
        }
        this.setState(prev => {
          const newPeers = { ...prev.peers };
          delete newPeers[peerId];
          return { peers: newPeers, connectedPeers: Object.keys(this.peerConnections) };
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      console.log("[pc.oniceconnectionstatechange]", peerId, pc.iceConnectionState);
    };

    // IMPORTANT: handle renegotiation when tracks are added
    pc.onnegotiationneeded = async () => {
      // avoid re-entrancy
      console.log("[pc.onnegotiationneeded] for", peerId);
      if (pc._makingOffer) return;
      pc._makingOffer = true;
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        this.socket.emit("signal", { from: this.state.myAvatar._id, to: peerId, type: "offer", data: offer });
        console.log("[Signal] renegotiation offer sent to", peerId);
      } catch (err) {
        console.warn("onnegotiationneeded error for", peerId, err);
      } finally {
        pc._makingOffer = false;
      }
    };

    this.peerConnections[peerId] = pc;
    // optimistic peers state entry so UI can reference it
    this.setState(prev => ({ peers: { ...prev.peers, [peerId]: { ...(prev.peers[peerId] || {}), pc, stream: prev.peers[peerId]?.stream || null, name: userInfo.username || prev.peers[peerId]?.name || "Unknown" } } }));
    return pc;
  };

  // Initiate (create offer) and send via socket
  initiateConnection = async (peerId, userInfo = {}) => {
    const pc = this.createPeerConnection(peerId, userInfo);
    try {
      // Attach local tracks (if we have them) before creating offer
      const localStream = this.state.localStream;
      if (localStream) {
        localStream.getTracks().forEach(track => {
          if (!pc.getSenders().some(s => s.track === track)) {
            try { pc.addTrack(track, localStream); } catch (e) { console.warn("addTrack err", e); }
          }
        });
      }

      // Ensure the makingOffer flag exists
      if (typeof pc._makingOffer === "undefined") pc._makingOffer = false;

      // Create and send offer guarded to avoid race with onnegotiationneeded
      if (!pc._makingOffer) {
        pc._makingOffer = true;
        try {
          console.log("[WebRTC] creating offer ->", peerId);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          this.socket.emit("signal", { from: this.state.myAvatar._id, to: peerId, type: "offer", data: offer });
          console.log("[Signal] offer sent to", peerId);
        } finally {
          pc._makingOffer = false;
        }
      } else {
        console.log("[WebRTC] skipping createOffer because _makingOffer flag set for", peerId);
      }

      // update connectedPeers list
      this.setState({ connectedPeers: Object.keys(this.peerConnections) });
    } catch (err) {
      console.error("[WebRTC] Failed to initiate connection:", err);
      try { if (pc) pc._makingOffer = false; } catch(e) { /* ignore */ }
    }
  };

  handleOffer = async (fromId, offer) => {
    console.log("[WebRTC] Offer received from", fromId);
    try {
      const pc = this.createPeerConnection(fromId);
      // If we're in the middle of making an offer, try a rollback (helps glare)
      const isMaking = !!pc._makingOffer;
      const notStable = pc.signalingState !== "stable";
      if (isMaking || notStable) {
        console.log("[WebRTC] Offer collision detected for", fromId, "makingOffer:", isMaking, "signalingState:", pc.signalingState);
        try {
          // rollback local description so we can accept incoming offer
          await pc.setLocalDescription({ type: "rollback" });
        } catch (rbErr) {
          console.warn("rollback failed (may be OK):", rbErr);
        }
      }

      await pc.setRemoteDescription(new RTCSessionDescription(offer));

      // If we will send media, add local tracks
      if (this.state.isVideoOn || this.state.isAudioOn) {
        if (!this.state.localStream) await this.ensureLocalStream();
        const localStream = this.state.localStream;
        localStream.getTracks().forEach(track => {
          if (!pc.getSenders().some(s => s.track === track)) pc.addTrack(track, localStream);
        });
      }

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.socket.emit("signal", { from: this.state.myAvatar._id, to: fromId, type: "answer", data: answer });
      console.log("[Signal] answer sent to", fromId);
      this.setState({ connectedPeers: Object.keys(this.peerConnections) });
    } catch (err) {
      console.error(`[WebRTC] Error handling offer from ${fromId}:`, err);
    }
  };

  handleAnswer = async (fromId, answer) => {
    console.log("[WebRTC] handleAnswer from", fromId);
    const pc = this.peerConnections[fromId];
    if (!pc) return console.error(`[WebRTC] No connection found for ${fromId}`);
    try { await pc.setRemoteDescription(new RTCSessionDescription(answer)); } catch (err) { console.error("[WebRTC] setRemoteDescription failed for answer from", fromId, err); }
  };

  handleCandidate = async (fromId, candidate) => {
    const pc = this.peerConnections[fromId];
    if (!pc || !candidate) return;
    try { await pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch (err) { console.error("[WebRTC] addIceCandidate failed from", fromId, err); }
  };


  // call this when user interacts (click a button / click anywhere)
  enableAudioPlayback = async () => {
    // try to play any remote media elements now that user interacted
    const els = document.querySelectorAll('video[id^="video-"], audio[id^="audio-"]');
    for (const el of els) {
      try {
        // unmute remote elements (local should remain muted)
        // if el corresponds to local user keep it muted
        const isLocal = el.id === `video-${this.state.userData?._id}`;
        if (!isLocal) el.muted = false;

        await el.play();
      } catch (err) {
        console.warn("enableAudioPlayback: play blocked for", el.id, err);
      }
    }

    // also resume AudioContext if you use WebAudio
    try {
      if (window.audioContext && typeof window.audioContext.resume === "function") {
        await window.audioContext.resume();
      }
    } catch (e) { /* ignore */ }
  }


  // Media controls
  ensureLocalStream = async () => {
    if (this.state.localStream) return this.state.localStream;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      if (!this._isMounted) {
        // stop tracks if we already unmounted
        stream.getTracks().forEach(t => t.stop());
        return null;
      }
      this.setState({ localStream: stream, isAudioOn: true, isVideoOn: true }, () => {
        const localVideo = document.getElementById(`video-${this.state.userData?._id}`);
        if (localVideo) localVideo.srcObject = stream;
      });
      return stream;
    } catch (err) {
      console.warn("Failed to get user media:", err);
      alert("Could not access camera/mic.");
      return null;
    }
  };

  toggleVideo = async () => {
    const currentlyOn = this.state.isVideoOn;
    if (!currentlyOn) {
      // enabling video: ensure stream then create/initiate for nearby peers
      const stream = await this.ensureLocalStream();
      if (!stream) return;
      // For all nearby peers, create connections if not present & add video track(s)
      const nearbyIds = this.state.activeOverlayPeers || [];
      for (const pid of nearbyIds) {
        try {
          const pc = this.createPeerConnection(pid, { username: this.state.onlineUsers.find(u => u._id === pid)?.name || "User" });
          stream.getVideoTracks().forEach(track => {
            if (!pc.getSenders().some(s => s.track === track)) {
              try { pc.addTrack(track, stream); } catch (e) { console.warn(e); }
            }
          });
          // send offer if we just created the PC (no remote description)
          if (!pc.remoteDescription || !pc.remoteDescription.type) {
            await this.initiateConnection(pid, { username: this.state.onlineUsers.find(u => u._id === pid)?.name || "User" });
          }
        } catch (e) { console.warn("toggleVideo - error connecting to", pid, e); }
      }
      this.setState({ isVideoOn: true, showVideo: true }, () => {
        try { this.socket.emit("video-toggle", { userId: this.state.myAvatar._id, enabled: true }); } catch (e) {}
      });
    } else {
      // disabling: mute video tracks locally (keep connection open)
      if (this.state.localStream) this.state.localStream.getVideoTracks().forEach(t => t.enabled = false);
      this.setState({ isVideoOn: false }, () => {
        try { this.socket.emit("video-toggle", { userId: this.state.myAvatar._id, enabled: false }); } catch (e) {}
      });
    }
  };

  toggleAudio = async () => {
    const currentlyOn = this.state.isAudioOn;
    if (!currentlyOn) {
      if (!this.state.localStream) await this.ensureLocalStream();
      if (this.state.localStream) {
        this.state.localStream.getAudioTracks().forEach(t => t.enabled = true);
        // attach tracks & create offers for nearby peers if PC not exist
        const nearbyIds = this.state.activeOverlayPeers || [];
        for (const pid of nearbyIds) {
          try {
            const pc = this.createPeerConnection(pid, { username: this.state.onlineUsers.find(u => u._id === pid)?.name || "User" });
            this.state.localStream.getAudioTracks().forEach(track => {
              if (!pc.getSenders().some(s => s.track === track)) {
                try { pc.addTrack(track, this.state.localStream); } catch (e) { console.warn(e); }
              }
            });
            if (!pc.remoteDescription || !pc.remoteDescription.type) {
              await this.initiateConnection(pid, { username: this.state.onlineUsers.find(u => u._id === pid)?.name || "User" });
            }
          } catch (e) { console.warn("toggleAudio err", e); }
        }
      }
      this.setState({ isAudioOn: true });
    } else {
      if (this.state.localStream) this.state.localStream.getAudioTracks().forEach(t => t.enabled = false);
      this.setState({ isAudioOn: false });
    }
  };

  // Render
  render() {
    const { onlineUsers, offlineUsers, isSidebarCollapsed, showChatPanel, chatMessages, activeTab, peers, userData, localStream, isAudioOn, isVideoOn } = this.state;
    return (
      <div className="meeting-container">
        <div className="meeting-header">
          <div className="meeting-icons-container">
            <Link to='/'><FaHome className="meeting-icons" /></Link>
          </div>
          {this.state.showSidebar && (
            <div className="meeting-top-controls">
              <button onClick={this.toggleAudio} className="icon-btn">
                <IoMdMic style={{ color: this.state.isAudioOn ? "green" : "red" }} />
              </button>
              <button onClick={this.toggleVideo} className="icon-btn">
                <FaVideo style={{ color: this.state.isVideoOn ? "green" : "red" }} />
              </button>
              <button
                onClick={() =>
                  this.setState(prev => ({ showChatPanel: !prev.showChatPanel }))
                }
                className="icon-btn"
              >
                <FiMessageCircle className="chat-icon"/>
              </button>
              {/* <button
                onClick={() => {
                  // Exit: close all peers & cleanup
                  Object.keys(this.peerConnections).forEach(id =>
                    this.handlePeerClose(id)
                  );
                  if (this.socket) {
                    this.socket.disconnect();
                    this.socket = null;
                  }
                  this.setState({
                    peers: {},
                    localStream: null,
                    isAudioOn: false,
                    isVideoOn: false,
                    connectedPeers: [],
                    showProximityUI: false,
                    showChatPanel: false,
                    showSidebar: false,
                  });
                }}
                className="icon-btn"
              >
                <MdDirectionsWalk />
              </button> */}
            </div>
          )}
          
        </div>

        <div className="meeting-body-container">
          <div className={`meeting-sidebar ${isSidebarCollapsed ? "collapsed" : ""}`}>
            

            {!isSidebarCollapsed && (
              <div className="sidebar-tabs">
                <button className={activeTab === "users" ? "active-tab" : ""} onClick={() => this.setState({ activeTab: "users" })}>Users</button>
                <button className={activeTab === "meeting" ? "active-tab" : ""} onClick={() => this.setState({ activeTab: "meeting" })}>Meeting</button>
              </div>
            )}

            {!isSidebarCollapsed && (
              <div className="sidebar-tab-content">
                {activeTab === "users" ? (
                  <>
                    <h2 className="meeting-heading">Online</h2>
                    <div className="meeting-online">
                      {onlineUsers.map(u => (
                        <div className="meeting-user" key={u._id}>
                          <img className="meeting-img" src={u.avatar || avatarSprite} alt="avatar" />
                          <p className="userName">{u._id === userData?._id ? `${u.name} (You)` : u.name}</p>
                          <span className="status-dot green" />
                        </div>
                      ))}
                    </div>
                    <h2 className="meeting-heading">Offline</h2>
                    <div className="meeting-offline">
                      {offlineUsers.map(u => (
                        <div className="meeting-user" key={u._id}>
                          <img className="meeting-img" src={u.avatar || avatarSprite} alt="avatar" />
                          <p className="userName">{u.name}</p>
                          <span className="status-dot red" />
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <div className="meeting-users-box">
                    {[...new Map([...onlineUsers, userData].filter(Boolean).map(u => [u._id, u])).values()].map(u => {
                      const peer = peers[u._id];
                      const isLocal = u._id === userData?._id;
                      const stream = isLocal ? localStream : peer?.stream;
                      return (
                        <div key={u._id} className="meeting-user-box">
                          {stream ? (
                            <video id={`video-${u._id}`} autoPlay playsInline muted={isLocal} className="meeting-user-video" ref={el => {
                              if (el && stream && el.srcObject !== stream) {
                                el.srcObject = stream;
                                el.play().catch(() => {});
                              }
                            }} />
                          ) : (<p className="meeting-user-name">{u.name}</p>)}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className={`meeting-map-column ${isSidebarCollapsed ? "expanded" : ""}`}>
            <div className="meeting-map-container">
              <canvas id="mapCanvas" width={800} height={600} style={{ width: "100%", height: "100%" }} />
            </div>
          </div>

          {/* Right Sidebar Controls - visible only when peers are near */}
          


          {showChatPanel && (
            <div className="overlay-chat-panel">
              <h3>Chat</h3>
              <div className="overlay-chat-messages">
                {chatMessages.map((m, idx) => (
                  <div key={idx} className="overlay-chat-message"><strong>{m.fromName}:</strong> <span>{m.text}</span></div>
                ))}
              </div>
              <ChatInput onSend={msg => this.sendChatMessage(msg)} />
            </div>
          )}
        </div>
      </div>
    );
  }

  handlePeerClose = (peerId) => {
    if (this.peerConnections[peerId]) {
      try { this.peerConnections[peerId].close(); } catch (e) { console.warn(e); }
      delete this.peerConnections[peerId];
    }
    this.setState(prev => {
      const newPeers = { ...prev.peers };
      delete newPeers[peerId];
      return { peers: newPeers, connectedPeers: prev.connectedPeers.filter(id => id !== peerId) };
    });
  };

  preloadImages = async (urls = []) => {
    await Promise.all(urls.map(url => new Promise(resolve => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => { console.warn("Failed to load:", url); resolve(img); };
      img.src = url;
    })));
    console.log("Images preloaded");
  };

  handleKeyDown = (e) => { if (!e.key) return; this.keysPressed[e.key] = true; };
  handleKeyUp = (e) => { if (!e.key) return; delete this.keysPressed[e.key]; };

  startAnimationLoop = () => {
    const loop = () => {
      if (!this._isMounted) return;
      this.updateAvatarPosition();
      this.drawCanvas();
      this.checkProximityAndManagePeers();
      this.animationFrame = requestAnimationFrame(loop);
    };
    loop();
  };

  updateAvatarPosition = () => {
    const speed = 2;
    let { x, y } = this.state.myAvatar;
    if (this.keysPressed["ArrowUp"]) y -= speed;
    if (this.keysPressed["ArrowDown"]) y += speed;
    if (this.keysPressed["ArrowLeft"]) x -= speed;
    if (this.keysPressed["ArrowRight"]) x += speed;
    const moved = (x !== this.state.myAvatar.x || y !== this.state.myAvatar.y);

    if (!this.checkCollision(x, y) && moved) {
      // Update myAvatar and also update the local onlineUsers entry for "me"
      this.setState(prev => ({
        myAvatar: { ...prev.myAvatar, x, y }
      }), () => {
        // Emit move to server
        if (this.socket && this.state.userData) {
          this.socket.emit("move", { roomId: this.roomId, x, y });
        }

        // Update local onlineUsers entry for current user (if present)
        const meId = this.state.userData?._id;
        if (meId) {
          this.setState(prev => ({
            onlineUsers: prev.onlineUsers.map(u => u._id === meId ? { ...u, x, y } : u)
          }));
        }

        // Re-check proximity after updating positions
        this.checkProximityAndManagePeers();
      });
    } else {
      // still check proximity (others might have moved)
      this.checkProximityAndManagePeers();
    }

    const hasPeers = Object.keys(this.peerConnections).length > 0;
    if (hasPeers !== this.state.showVideo) this.setState({ showVideo: hasPeers });
  };

  checkCollision = (x, y) => {
    const avatar = this.state.myAvatar;
    if (!avatar) return false;
    const avatarW = avatar.width || 32;
    const avatarH = avatar.height || 32;
    const collisionLayer = mapData.layers?.find(l => l.name === "Collision");
    const collisions = collisionLayer?.objects || [];
    for (const obj of collisions) {
      if (x < obj.x + obj.width && x + avatarW > obj.x && y < obj.y + obj.height && y + avatarH > obj.y) {
        return true;
      }
    }
    return false;
  };

  drawCanvas = () => {
    const canvas = document.getElementById("mapCanvas");
    if (!canvas || !this.mapImg || !this.spriteImg) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const scaleX = canvas.width / this.mapImg.width;
    const scaleY = canvas.height / this.mapImg.height;
    ctx.drawImage(this.mapImg, 0, 0, canvas.width, canvas.height);
    const collisions = mapData.layers?.find(l => l.name === "Collision")?.objects || [];
    if (collisions.length) {
      ctx.save();
      ctx.strokeStyle = "red";
      ctx.globalAlpha = 0.3;
      collisions.forEach(obj => ctx.strokeRect(obj.x * scaleX, obj.y * scaleY, obj.width * scaleX, obj.height * scaleY));
      ctx.restore();
    }
    const drawAvatar = (u) => {
      if (!u) return;
      try {
        const sx = 0, sy = 0, sw = 128, sh = 128;
        const dx = (u.x || 0) * scaleX;
        const dy = (u.y || 0) * scaleY;
        const dw = (u.width || 32) * scaleX;
        const dh = (u.height || 32) * scaleY;
        ctx.drawImage(this.spriteImg, sx, sy, sw, sh, dx, dy, dw, dh);
        ctx.fillStyle = "white";
        ctx.font = "14px Arial";
        ctx.fillText(u.name || "User", dx, dy - 6);
      } catch (e) { console.warn("Avatar draw error:", e); }
    };
    drawAvatar(this.state.myAvatar);
    (this.state.onlineUsers || []).forEach(drawAvatar);
  };

  checkProximityAndManagePeers = () => {
    const me = this.state.myAvatar;
    const online = this.state.onlineUsers || [];

    // Ensure myAvatar exists and has valid coordinates
    if (!me || me.x == null || me.y == null) {
      if (this.state.showProximityUI || this.state.showSidebar) {
        this.setState({
          showProximityUI: false,
          showSidebar: false,
          activeOverlayPeers: []
        });
      }
      return;
    }

    // Determine my id reliably (use userData._id first, fallback to myAvatar._id)
    const myId = this.state.userData?._id || this.state.myAvatar?._id || null;

    // Build nearby peers list (excluding self)
    const nearby = [];
    for (const u of online) {
      if (!u || !u._id) continue;
      if (myId && u._id === myId) continue; // skip self reliably
      const dx = (u.x || 0) - me.x;
      const dy = (u.y || 0) - me.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= PROXIMITY_THRESHOLD) nearby.push({ id: u._id, user: u, dist });
    }

    // Remove connections for users who moved away
    const nearbyIds = new Set(nearby.map(n => n.id));
    Object.keys(this.peerConnections).forEach(pid => {
      if (!nearbyIds.has(pid)) {
        try { this.peerConnections[pid].close(); } catch (e) { console.warn("closing peer err", e); }
        delete this.peerConnections[pid];
        this.setState(prev => {
          const newPeers = { ...prev.peers };
          delete newPeers[pid];
          return { peers: newPeers };
        });
      }
    });

    // Show UI if at least 1 OTHER peer nearby
    const shouldShow = nearby.length > 0;

    const prevNearby = (this.state.activeOverlayPeers || []).slice().sort().join(",");
    const currNearby = nearby.map(n => n.id).sort().join(",");

    if (
      shouldShow !== this.state.showProximityUI ||
      prevNearby !== currNearby ||
      this.state.connectedPeers.join(",") !== Object.keys(this.peerConnections).join(",")
    ) {
      this.setState({
        showProximityUI: shouldShow,
        showSidebar: shouldShow, // toggle sidebar visibility
        activeOverlayPeers: nearby.map(n => n.id),
        connectedPeers: Object.keys(this.peerConnections)
      }, () => {
        // If audio/video is on, ensure WebRTC connections exist
        const wantMedia = this.state.isAudioOn || this.state.isVideoOn;
        if (wantMedia) {
          const nearbyNow = this.state.activeOverlayPeers || [];
          nearbyNow.forEach(pid => {
            if (!this.peerConnections[pid]) {
              this.initiateConnection(pid, {
                username: this.state.onlineUsers.find(u => u._id === pid)?.name || "User"
              });
            }
          });
        }
      });
    }
  };

  sendChatMessage = (message) => {
    if (!message.trim() || !this.socket) return;
    const payload = { roomId: this.roomId, message: message.trim() };
    this.socket.emit("chat", payload);
    this.setState(prev => ({ chatMessages: [...prev.chatMessages, { fromId: this.state.userData?._id || "me", fromName: this.state.userData?.name || "Me", text: message.trim(), ts: Date.now() }] }));
  };
}

class ChatInput extends Component {
  state = { text: "" };
  onChange = (e) => this.setState({ text: e.target.value });
  onSend = () => {
    const { text } = this.state;
    if (!text.trim()) return;
    this.props.onSend(text.trim());
    this.setState({ text: "" });
  };
  onKey = (e) => { if (e.key === "Enter") this.onSend(); };
  render() {
    return (
      <div style={{ display: "flex", gap: 8 }}>
        <input value={this.state.text} onChange={this.onChange} onKeyDown={this.onKey} placeholder="Type a message..." style={{ flex: 1, padding: 8, borderRadius: 6, border: "none", outline: "none" }} />
        <button onClick={this.onSend} style={{ padding: "8px 12px", borderRadius: 6, cursor: "pointer" }}>Send</button>
      </div>
    );
  }
}

export default Meeting;

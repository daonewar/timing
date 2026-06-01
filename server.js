const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { MongoClient, ObjectId } = require('mongodb');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const mongoUri = "mongodb+srv://appsmith:lWKhtZRTstMnBIAs@cluster0.zwfc5.mongodb.net/fileDB";
const client = new MongoClient(mongoUri);
let raceCollection;

async function connectDb() {
    try {
        await client.connect();
        const db = client.db("timer");
        raceCollection = db.collection("races");
        console.log("Connected to MongoDB");
    } catch (e) {
        console.error("DB Connection Error", e);
    }
}
connectDb();

app.use(express.static(__dirname));

const rooms = {};

io.on('connection', (socket) => {
    // Get all races (Past from DB, Live from memory)
    socket.on('get-races', async () => {
        const pastRaces = await raceCollection.find({}).sort({ date: -1 }).toArray();
        const liveRaces = Object.keys(rooms).map(id => ({
            roomId: id,
            name: rooms[id].raceName,
            status: 'live'
        }));
        socket.emit('races-list', { past: pastRaces, live: liveRaces });
    });

    // Manager Login
    socket.on('manager-login', (code) => {
        if (code?.trim() === 'HUSKIES77') {
            socket.emit('manager-login-success');
        } else {
            socket.emit('error-msg', 'Invalid Manager Access Code');
        }
    });

    // Manager Delete Race
    socket.on('delete-race', async (raceId) => {
        try {
            await raceCollection.deleteOne({ _id: new ObjectId(raceId) });
            socket.emit('refresh-races');
        } catch (e) { console.error(e); }
    });

    // Get specific race data for editing or viewing results
    socket.on('get-race-data', async (raceId) => {
        try {
            const race = await raceCollection.findOne({ _id: new ObjectId(raceId) });
            socket.emit('race-data-loaded', race);
        } catch (e) { console.error(e); }
    });

    // Manager Update Race
    socket.on('update-race', async (data) => {
        try {
            const { id, name, startList, allSplits, raceStartTime, raceStopTime, lapDist, isHeatsEnabled, heatData } = data;
            await raceCollection.updateOne({ _id: new ObjectId(id) }, { 
                $set: { name, startList, allSplits, raceStartTime, raceStopTime, lapDist, isHeatsEnabled, heatData } 
            });
            socket.emit('refresh-races');
            socket.emit('race-updated-success');
        } catch (e) { console.error(e); }
    });

    // Manager creates a room
    socket.on('create-room', (accessCode, raceName) => {
        if (accessCode?.trim() !== 'HUSKIES77') {
            socket.emit('error-msg', 'Invalid Manager Access Code');
            return;
        }
        const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
        rooms[roomId] = { 
            managerId: socket.id, 
            raceName: raceName || "Unnamed Race",
            startTime: null, 
            isStopped: false, 
            stopTime: null,
            leaderboard: [],
            isHeatsEnabled: false,
            currentHeat: 1,
            heatData: {}
        };
        socket.join(roomId);
        socket.emit('room-created', roomId, rooms[roomId].raceName);
    });

    socket.on('toggle-heats', (roomId, enabled) => {
        if (rooms[roomId]) {
            rooms[roomId].isHeatsEnabled = enabled;
            io.to(roomId).emit('heats-toggled', enabled);
        }
    });

    socket.on('set-current-heat', (roomId, heatIdx) => {
        if (rooms[roomId]) {
            rooms[roomId].currentHeat = parseInt(heatIdx);
            io.to(roomId).emit('heat-changed', rooms[roomId].currentHeat);
        }
    });

    socket.on('start-race', (roomId) => {
        if (rooms[roomId]) {
            const startTime = Date.now();
            const room = rooms[roomId];
            if (room.isHeatsEnabled) {
                if (!room.heatData[room.currentHeat]) room.heatData[room.currentHeat] = {};
                room.heatData[room.currentHeat].startTime = startTime;
                room.heatData[room.currentHeat].stopTime = null;
            } else {
                room.startTime = startTime;
                room.stopTime = null;
            }
            room.isStopped = false;
            io.to(roomId).emit('race-started', startTime, room.isHeatsEnabled ? room.currentHeat : null);
        }
    });

    socket.on('stop-race', (roomId) => {
        if (rooms[roomId]) {
            const stopTime = Date.now();
            const room = rooms[roomId];
            if (room.isHeatsEnabled) {
                if (room.heatData[room.currentHeat]) {
                    room.heatData[room.currentHeat].stopTime = stopTime;
                }
            } else {
                room.stopTime = stopTime;
            }
            room.isStopped = true;
            io.to(roomId).emit('race-stopped', stopTime, room.isHeatsEnabled ? room.currentHeat : null);
        }
    });

    // Manager ends and saves the race
    socket.on('end-race', async (roomId, raceState) => {
        if (rooms[roomId]) {
            await raceCollection.insertOne({
                name: rooms[roomId].raceName,
                date: new Date(),
                startList: raceState.startList,
                allSplits: raceState.allSplits,
                raceStartTime: raceState.raceStartTime,
                raceStopTime: raceState.raceStopTime,
                lapDist: raceState.lapDist,
                isHeatsEnabled: raceState.isHeatsEnabled,
                heatData: raceState.heatData
            });
            delete rooms[roomId];
            socket.emit('race-ended-success');
        }
    });

    // Manager resets the race
    socket.on('reset-race', (roomId) => {
        if (rooms[roomId]) {
            rooms[roomId].startTime = null;
            rooms[roomId].isStopped = false;
            rooms[roomId].stopTime = null;
            io.to(roomId).emit('race-reset');
        }
    });

    // Camera joins a room
    socket.on('join-camera', (roomId) => {
        if (rooms[roomId]) {
            socket.join(roomId);
            io.to(rooms[roomId].managerId).emit('camera-status', 'Connected');
            socket.emit('camera-joined', roomId);
            if (rooms[roomId].startTime) {
                if (rooms[roomId].isStopped) {
                    socket.emit('race-stopped', rooms[roomId].stopTime);
                } else {
                    socket.emit('race-started', rooms[roomId].startTime);
                }
            }
        } else {
            socket.emit('error-msg', 'Invalid Room Code');
        }
    });

    // Viewer joins a room
    socket.on('join-viewer', (roomId) => {
        if (rooms[roomId]) {
            socket.join(roomId);
            socket.emit('viewer-joined', roomId);
            // Request current state from manager for the new viewer
            io.to(rooms[roomId].managerId).emit('request-sync');
        } else {
            socket.emit('error-msg', 'Invalid Room Code');
        }
    });

    // Audio Broadcast & Control
    socket.on('broadcast-audio', (data) => {
        const { roomId, command, target } = data;
        if (rooms[roomId]) {
            if (target === 'camera') {
                socket.to(roomId).emit('play-audio', command);
            } else {
                socket.emit('play-audio', command);
            }

            if (command === 'start') {
                const startTime = Date.now();
                const room = rooms[roomId];
                if (room.isHeatsEnabled) {
                    if (!room.heatData[room.currentHeat]) room.heatData[room.currentHeat] = {};
                    room.heatData[room.currentHeat].startTime = startTime;
                    room.heatData[room.currentHeat].stopTime = null;
                } else {
                    room.startTime = startTime;
                    room.stopTime = null;
                }
                room.isStopped = false;
                io.to(roomId).emit('race-started', startTime, room.isHeatsEnabled ? room.currentHeat : null);
            } else if (command === 'false-start') {
                const room = rooms[roomId];
                if (room.isHeatsEnabled) {
                    delete room.heatData[room.currentHeat];
                } else {
                    room.startTime = null;
                }
                room.isStopped = false;
                room.stopTime = null;
                io.to(roomId).emit('race-false-start', room.isHeatsEnabled ? room.currentHeat : null);
            }
        }
    });

    // Relay synced data from Manager to Viewers (broadcast to room)
    socket.on('sync-to-viewers', (data) => {
        socket.to(data.roomId).emit('viewer-update', data);
    });

    // Relay detection from Camera to Manager
    socket.on('detection', (data) => {
        if (rooms[data.roomId]) {
            io.to(rooms[data.roomId].managerId).emit('new-split', {
                timestamp: data.timestamp,
                image: data.image,
                heatIndex: rooms[data.roomId].isHeatsEnabled ? rooms[data.roomId].currentHeat : null
            });
        }
    });
});

server.listen(3000, () => console.log('TIMERTHING running on http://localhost:3000'));
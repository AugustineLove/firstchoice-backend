import http from 'http';
import app from './app';
import dotenv from 'dotenv';
import { initSocket } from './socket/socket.manager';
import { expireStaleBookings } from './services/hotel.service';

dotenv.config();

const PORT = process.env.PORT || 5000;

const httpServer = http.createServer(app);
const io = initSocket(httpServer);

app.set('io', io);

setInterval(() => expireStaleBookings(6).catch(console.error), 15 * 60 * 1000);

httpServer.listen(PORT, () => {
  console.log(`🚀 Robust server running on port ${PORT}`);
  console.log(`⚡ Socket.IO ready`);
});
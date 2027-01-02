// NEUXENT backend entry point.
// Only app setup lives here; every route is in routes/, the logic they
// share is in services/, lib/ (Supabase + Gemini clients) and middleware/.
import './config/env.js'; // first: loads .env and stops boot if keys are missing
import express from 'express';
import cors from 'cors';

import subjectiveRoutes from './routes/subjective.js';
import brainfeedRoutes from './routes/brainfeed.js';
import qrRoutes from './routes/qr.js';
import paymentRoutes from './routes/payments.js';
import ailabsRoutes from './routes/ailabs.js';
import testRoutes from './routes/tests.js';
import storageRoutes from './routes/storage.js';
import examPatternRoutes from './routes/examPatterns.js';
import poolRoutes from './routes/pool.js';
import adminPoolRoutes from './routes/adminPool.js';
import reportRoutes from './routes/reports.js';
import orderRoutes from './routes/orders.js';
import accountRoutes from './routes/account.js';
import { watchPhotos } from './services/photoSpace.js';
import { recoverOrders, releaseOrders, watchOrders } from './services/orders/build.js';

const app = express();
const PORT = process.env.PORT || 5000;

// 🔒 2. HARDENED CORS SECURITY POLICY
const allowedOrigins = process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : ['http://localhost:5173'];
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      callback(new Error('Access blocked by Infinity Security Framework Gateway (CORS Violation).'));
    }
  },
  // navigator.sendBeacon (BrainFeed tab-close save) always sends in
  // credentials mode "include"; without this header the browser blocks it.
  // Safe here because only the allowed origins above ever get CORS headers.
  credentials: true
}));

// Reduced payload window safely from 50mb to 15mb to prevent malicious DoS memory utilization overheads
app.use(express.json({
  limit: '15mb',
  // Razorpay signs the exact raw bytes of its webhook body, so keep them for that one route.
  verify: (req, _res, buf) => {
    if (req.originalUrl && req.originalUrl.startsWith('/api/payments/webhook')) req.rawBody = Buffer.from(buf);
  }
}));
app.use(express.urlencoded({ limit: '15mb', extended: true }));

app.get('/', (req, res) => {
  res.send('Infinity Airtight Production Engine Live! ⚡🚀');
  recoverOrders(); // this address is also the 10-minute ping
});

// Each router carries the full /api/... paths, so every URL is unchanged.
app.use(subjectiveRoutes);
app.use(brainfeedRoutes);
app.use(qrRoutes);
app.use(paymentRoutes);
app.use(ailabsRoutes);
app.use(testRoutes);
app.use(storageRoutes);
app.use(examPatternRoutes);
app.use(poolRoutes);
app.use(adminPoolRoutes);
app.use(reportRoutes);
app.use(orderRoutes);
app.use(accountRoutes);

app.listen(PORT, () => {
  console.log(`🔥 Production Secure Server running active on port: ${PORT}`);
  watchOrders();
  watchPhotos();
});

// A deploy stops this server: hand its unfinished orders to the next one.
process.on('SIGTERM', async () => {
  await releaseOrders();
  process.exit(0);
});

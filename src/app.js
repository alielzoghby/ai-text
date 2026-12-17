import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import textRoutes from './routes/text.route.js';
import errorMiddleware from './middlewares/error.middleware.js';
import authMiddleware from './middlewares/auth.middleware.js';

// Load environment variables
dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
// Screenshots for /api/translate-image arrive as base64 (Vercel caps request bodies at 4.5 MB).
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true }));

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

// Routes (/health above stays open; everything under /api needs the API key when API_SECRET is set)
app.use('/api', authMiddleware, textRoutes);

// Global error handling middleware (must be last)
app.use(errorMiddleware);

// Start server (tests import the app and listen on a free port themselves)
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
  });
}

export default app;

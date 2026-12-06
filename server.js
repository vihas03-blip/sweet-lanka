/* ==========================================================================
   DILENA RASA GAMANA: SERVER (Node.js + Express + MongoDB)
   - Serves the website, the reviews API and the customer photo/video gallery.
   - Customers:
       GET  /api/reviews    approved reviews          POST /api/reviews
       GET  /api/gallery    approved photos/videos    POST /api/gallery  (multipart: file, name, caption)
   - You (admin, needs the x-admin-key header = ADMIN_KEY in .env):
       GET    /api/admin/reviews          PATCH/DELETE /api/admin/reviews/:id
       GET    /api/admin/gallery          all uploads, including ones waiting for approval
       PATCH  /api/admin/gallery/:id      body {"approved":true|false}
       DELETE /api/admin/gallery/:id      also deletes the file from the uploads folder
   ========================================================================== */
require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/dilena';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
// true  = new reviews show immediately.  false = you approve each review first.
const AUTO_APPROVE = (process.env.AUTO_APPROVE || 'true') === 'true';
// Photos and videos ALWAYS wait for your approval (strangers can upload files, so never auto-publish them).
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const MAX_UPLOAD_MB = 25;
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '10kb' }));

/* ----- Database ----- */
const Review = mongoose.model('Review', new mongoose.Schema({
  name:      { type: String, required: true, trim: true, maxlength: 40 },
  rating:    { type: Number, required: true, min: 1, max: 5 },
  comment:   { type: String, required: true, trim: true, maxlength: 300 },
  approved:  { type: Boolean, default: AUTO_APPROVE },
  createdAt: { type: Date, default: Date.now }
}));

const Upload = mongoose.model('Upload', new mongoose.Schema({
  name:      { type: String, required: true, trim: true, maxlength: 40 },
  caption:   { type: String, trim: true, maxlength: 200, default: '' },
  type:      { type: String, enum: ['image', 'video'], required: true },
  file:      { type: String, required: true },          // file name inside /uploads
  approved:  { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
}));

mongoose.connect(MONGODB_URI)
  .then(() => console.log('MongoDB connected'))
  .catch(err => { console.error('MongoDB connection failed:', err.message); process.exit(1); });

/* ----- Simple spam limits: per visitor, per hour ----- */
const makeLimit = max => {
  const hits = new Map();
  setInterval(() => hits.clear(), 60 * 60 * 1000).unref();
  return (req, res, next) => {
    const n = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, n);
    if (n > max) return res.status(429).json({ error: 'Too many uploads, please try again later.' });
    next();
  };
};
const limit = makeLimit(5);          // reviews
const uploadLimit = makeLimit(10);   // photos / videos

const publicView = r => ({ _id: r._id, name: r.name, rating: r.rating, comment: r.comment, approved: r.approved, createdAt: r.createdAt });
const galleryView = u => ({ _id: u._id, name: u.name, caption: u.caption, type: u.type, url: '/uploads/' + u.file, createdAt: u.createdAt });

/* ----- Customer routes: reviews ----- */
app.get('/api/reviews', async (req, res) => {
  try {
    const list = await Review.find({ approved: true }).sort({ createdAt: -1 }).limit(100);
    res.json(list.map(publicView));
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/reviews', limit, async (req, res) => {
  try {
    const { name, rating, comment, website } = req.body || {};
    if (website) return res.status(201).json({ approved: false });   // hidden spam-trap field was filled: pretend OK, save nothing
    const r = Number(rating);
    if (typeof name !== 'string' || typeof comment !== 'string' || !name.trim() || !comment.trim() || !Number.isInteger(r) || r < 1 || r > 5)
      return res.status(400).json({ error: 'Invalid review' });
    const doc = await Review.create({ name: name.trim().slice(0, 40), rating: r, comment: comment.trim().slice(0, 300) });
    res.status(201).json(publicView(doc));
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

/* ----- Customer routes: photo / video gallery ----- */
// We choose the file name and extension ourselves; the customer's file name is never used.
const TYPES = {
  'image/jpeg': ['.jpg', 'image'], 'image/png': ['.png', 'image'], 'image/webp': ['.webp', 'image'],
  'video/mp4': ['.mp4', 'video'], 'video/webm': ['.webm', 'video'], 'video/quicktime': ['.mov', 'video']
};
const uploader = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + TYPES[file.mimetype][0])
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5 },
  fileFilter: (req, file, cb) => TYPES[file.mimetype] ? cb(null, true) : cb(new Error('BAD_TYPE'))
}).single('file');

const removeFile = name => fs.unlink(path.join(UPLOAD_DIR, name), () => {});

app.get('/api/gallery', async (req, res) => {
  try {
    const list = await Upload.find({ approved: true }).sort({ createdAt: -1 }).limit(200);
    res.json(list.map(galleryView));
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/gallery', uploadLimit, (req, res) => {
  uploader(req, res, async err => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `That file is too big. The limit is ${MAX_UPLOAD_MB} MB.` });
      if (err.message === 'BAD_TYPE') return res.status(400).json({ error: 'Please upload a JPG, PNG, WEBP, MP4, WEBM or MOV file.' });
      return res.status(400).json({ error: 'Upload failed. Please try again.' });
    }
    try {
      const { name, caption, website } = req.body || {};
      if (website) { if (req.file) removeFile(req.file.filename); return res.status(201).json({ ok: true }); }   // spam trap
      if (!req.file) return res.status(400).json({ error: 'Please choose a photo or video.' });
      if (typeof name !== 'string' || !name.trim()) { removeFile(req.file.filename); return res.status(400).json({ error: 'Please enter your name.' }); }
      await Upload.create({
        name: name.trim().slice(0, 40),
        caption: typeof caption === 'string' ? caption.trim().slice(0, 200) : '',
        type: TYPES[req.file.mimetype][1],
        file: req.file.filename
      });
      res.status(201).json({ ok: true, approved: false });
    } catch (e) {
      if (req.file) removeFile(req.file.filename);
      res.status(500).json({ error: 'Server error' });
    }
  });
});

/* ----- Admin routes (protected by ADMIN_KEY) ----- */
const admin = (req, res, next) => {
  if (!ADMIN_KEY || req.get('x-admin-key') !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  next();
};
app.get('/api/admin/reviews', admin, async (req, res) => {
  res.json(await Review.find().sort({ createdAt: -1 }));
});
app.patch('/api/admin/reviews/:id', admin, async (req, res) => {
  try {
    const d = await Review.findByIdAndUpdate(req.params.id, { approved: !!req.body.approved }, { new: true });
    d ? res.json(d) : res.status(404).json({ error: 'Not found' });
  } catch (e) { res.status(400).json({ error: 'Bad id' }); }
});
app.delete('/api/admin/reviews/:id', admin, async (req, res) => {
  try {
    const d = await Review.findByIdAndDelete(req.params.id);
    d ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' });
  } catch (e) { res.status(400).json({ error: 'Bad id' }); }
});

app.get('/api/admin/gallery', admin, async (req, res) => {
  const list = await Upload.find().sort({ createdAt: -1 });
  res.json(list.map(u => ({ ...galleryView(u), approved: u.approved })));
});
app.patch('/api/admin/gallery/:id', admin, async (req, res) => {
  try {
    const d = await Upload.findByIdAndUpdate(req.params.id, { approved: !!(req.body && req.body.approved) }, { new: true });
    d ? res.json({ ...galleryView(d), approved: d.approved }) : res.status(404).json({ error: 'Not found' });
  } catch (e) { res.status(400).json({ error: 'Bad id' }); }
});
app.delete('/api/admin/gallery/:id', admin, async (req, res) => {
  try {
    const d = await Upload.findByIdAndDelete(req.params.id);
    if (!d) return res.status(404).json({ error: 'Not found' });
    removeFile(d.file);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: 'Bad id' }); }
});

/* ----- Website files (only these folders, so .env stays private) ----- */
['css', 'js', 'images', 'videos'].forEach(d => app.use('/' + d, express.static(path.join(__dirname, d))));
// Customer uploads: browsers must not guess/execute them, only display them
app.use('/uploads', express.static(UPLOAD_DIR, {
  index: false, dotfiles: 'deny',
  setHeaders: res => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Security-Policy', "default-src 'none'; media-src 'self'; img-src 'self'"); }
}));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/index.html', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/stores.html', (req, res) => res.sendFile(path.join(__dirname, 'stores.html')));
app.get('/order.html', (req, res) => res.sendFile(path.join(__dirname, 'order.html')));
app.get('/about.html', (req, res) => res.sendFile(path.join(__dirname, 'about.html')));

app.listen(PORT, () => console.log(`Website + API running at http://localhost:${PORT}`));
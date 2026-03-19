require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  HeadObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

// ─── R2 Client Setup ───────────────────────────────────────────────────────────
const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

const BUCKET = process.env.R2_BUCKET_NAME;

// ─── Express Setup ─────────────────────────────────────────────────────────────
const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors({
  origin: process.env.FRONTEND_URL || '*',
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

app.use(express.json());

// ─── Multer (memory storage — stream directly to R2) ──────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB max
});

// ─── Health Check ──────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'NimbusR2 backend is running ✅' });
});

// ─── LIST FILES ────────────────────────────────────────────────────────────────
app.get('/files', async (req, res) => {
  const command = new ListObjectsV2Command({ Bucket: BUCKET });
  const response = await r2.send(command);

  const files = await Promise.all(
    (response.Contents || []).map(async (obj) => {
      const isImage = /\.(jpg|jpeg|png|gif|webp|svg)$/i.test(obj.Key);
      let previewUrl = null;

      if (isImage) {
        const signedCmd = new GetObjectCommand({ Bucket: BUCKET, Key: obj.Key });
        previewUrl = await getSignedUrl(r2, signedCmd, { expiresIn: 3600 });
      }

      return {
        key: obj.Key,
        name: obj.Key.split('_').slice(1).join('_') || obj.Key, // strip UUID prefix
        size: obj.Size,
        lastModified: obj.LastModified,
        previewUrl,
      };
    })
  );

  res.json({ files });
});

// ─── UPLOAD FILE ───────────────────────────────────────────────────────────────
app.post('/upload', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file provided' });

  const ext = path.extname(req.file.originalname);
  const baseName = path.basename(req.file.originalname, ext);
  const uniqueKey = `${uuidv4()}_${baseName}${ext}`;

  const command = new PutObjectCommand({
    Bucket: BUCKET,
    Key: uniqueKey,
    Body: req.file.buffer,
    ContentType: req.file.mimetype,
    ContentLength: req.file.size,
  });

  await r2.send(command);

  res.json({
    success: true,
    file: {
      key: uniqueKey,
      name: req.file.originalname,
      size: req.file.size,
      contentType: req.file.mimetype,
    },
  });
});

// ─── DELETE FILE ───────────────────────────────────────────────────────────────
app.delete('/files/:key', async (req, res) => {
  const key = decodeURIComponent(req.params.key);

  const command = new DeleteObjectCommand({ Bucket: BUCKET, Key: key });
  await r2.send(command);

  res.json({ success: true, deleted: key });
});

// ─── GET PREVIEW / SIGNED URL ─────────────────────────────────────────────────
app.get('/preview/:key', async (req, res) => {
  const key = decodeURIComponent(req.params.key);

  const command = new GetObjectCommand({ Bucket: BUCKET, Key: key });
  const url = await getSignedUrl(r2, command, { expiresIn: 3600 }); // 1 hour

  res.json({ url, expiresIn: 3600 });
});

// ─── FILE METADATA ─────────────────────────────────────────────────────────────
app.get('/files/:key/meta', async (req, res) => {
  const key = decodeURIComponent(req.params.key);

  const command = new HeadObjectCommand({ Bucket: BUCKET, Key: key });
  const response = await r2.send(command);

  res.json({
    key,
    size: response.ContentLength,
    contentType: response.ContentType,
    lastModified: response.LastModified,
  });
});

// ─── Start Server ──────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 NimbusR2 backend running on port ${PORT}`);
});

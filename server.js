const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const { createClient } = require('@supabase/supabase-js');
const path = require('path');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

dotenv.config();

const requiredEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'JWT_SECRET', 'ADMIN_USERNAME', 'ADMIN_PASSWORD'];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);
if (missingEnv.length > 0) throw new Error(`Missing required environment variables: ${missingEnv.join(', ')}`);
if (process.env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be at least 32 characters long.');
if (process.env.ADMIN_PASSWORD.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters long.');

const app = express();
const port = process.env.PORT || 3000;
const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin is not allowed by CORS.'));
  },
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// The service-role key is server-only. It must never be exposed to the browser.
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const rateLimitStore = new Map();
const rateLimit = ({ windowMs, max, keyPrefix }) => (req, res, next) => {
  const key = `${keyPrefix}:${req.ip}`;
  const now = Date.now();
  const entry = rateLimitStore.get(key);
  if (!entry || now - entry.windowStart >= windowMs) {
    rateLimitStore.set(key, { windowStart: now, count: 1 });
    return next();
  }
  entry.count += 1;
  if (entry.count > max) {
    res.setHeader('Retry-After', Math.ceil((windowMs - (now - entry.windowStart)) / 1000));
    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  }
  return next();
};
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [key, entry] of rateLimitStore.entries()) if (entry.windowStart < cutoff) rateLimitStore.delete(key);
}, 15 * 60 * 1000).unref();

const publicWriteLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, keyPrefix: 'public-write' });
const adminLoginLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, keyPrefix: 'admin-login' });
const ITEM_TYPES = new Set(['lost', 'found']);
const ITEM_STATUSES = new Set(['active', 'resolved']);
const allowedImageTypes = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, allowedImageTypes.has(file.mimetype))
});

const cleanText = (value, maxLength) => typeof value === 'string'
  ? value.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, maxLength)
  : '';
const isValidEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const isValidDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

const validateItem = (body) => {
  const value = {
    type: cleanText(body.type, 10).toLowerCase(),
    title: cleanText(body.title, 120),
    category: cleanText(body.category, 80),
    description: cleanText(body.description, 2000),
    location: cleanText(body.location, 200),
    date: cleanText(body.date, 10),
    contact_name: cleanText(body.contact_name, 120),
    contact_email: cleanText(body.contact_email, 254).toLowerCase()
  };
  if (!ITEM_TYPES.has(value.type)) return { error: 'Invalid item type.' };
  if (value.title.length < 2) return { error: 'Title must be between 2 and 120 characters.' };
  if (!value.category) return { error: 'Category is required.' };
  if (value.description.length < 5) return { error: 'Description must be at least 5 characters.' };
  if (!value.location) return { error: 'Location is required.' };
  if (!isValidDate(value.date)) return { error: 'Invalid item date. Use YYYY-MM-DD.' };
  if (!isValidEmail(value.contact_email)) return { error: 'A valid contact email is required.' };
  return { value };
};

app.get('/api/health', (req, res) => res.json({ status: 'ok', message: 'Backend is running' }));

app.post('/api/items', publicWriteLimit, upload.single('image'), async (req, res) => {
  try {
    const validation = validateItem(req.body);
    if (validation.error) return res.status(400).json({ error: validation.error });
    const { type, title, category, description, location, date, contact_name, contact_email } = validation.value;
    let image_url = cleanText(req.body.image_url, 1000) || null;

    if (req.file) {
      const fileName = `${crypto.randomUUID()}.${allowedImageTypes.get(req.file.mimetype)}`;
      const { error: uploadError } = await supabase.storage.from('items-images').upload(fileName, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false
      });
      if (uploadError) throw new Error('Image upload failed. Please try again.');
      image_url = supabase.storage.from('items-images').getPublicUrl(fileName).data.publicUrl;
    }

    const { data, error } = await supabase.from('items').insert([{
      type, title, category, description, location, item_date: date,
      contact_name: contact_name || null, contact_email, image_url, status: 'active'
    }]).select();
    if (error) throw error;
    return res.status(201).json({ message: 'Item created successfully', data: data[0] });
  } catch (err) {
    console.error('Error creating item:', err.message);
    return res.status(400).json({ error: err.message || 'Unable to create item.' });
  }
});

app.get('/api/items', async (req, res) => {
  try {
    const type = cleanText(req.query.type, 10).toLowerCase();
    const category = cleanText(req.query.category, 80);
    const search = cleanText(req.query.search, 100);
    if (type && !ITEM_TYPES.has(type)) return res.status(400).json({ error: 'Invalid item type.' });
    let query = supabase.from('items').select('*').order('created_at', { ascending: false });
    if (type) query = query.eq('type', type);
    if (category) query = query.eq('category', category);
    if (search) {
      const safeSearch = search.replace(/[^a-zA-Z0-9 _-]/g, ' ').replace(/\s+/g, ' ').trim();
      if (safeSearch) query = query.or(`title.ilike.%${safeSearch}%,description.ilike.%${safeSearch}%,location.ilike.%${safeSearch}%,category.ilike.%${safeSearch}%`);
    }
    const { data, error } = await query;
    if (error) throw error;
    return res.json(data);
  } catch (err) {
    console.error('Error fetching items:', err.message);
    return res.status(400).json({ error: 'Unable to fetch items.' });
  }
});

app.get('/api/items/:id', async (req, res) => {
  try {
    if (!/^[0-9a-fA-F-]{36}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid item ID.' });
    const { data, error } = await supabase.from('items').select('*').eq('id', req.params.id).single();
    if (error?.code === 'PGRST116') return res.status(404).json({ error: 'Item not found.' });
    if (error) throw error;
    return res.json(data);
  } catch (err) {
    console.error('Error fetching item:', err.message);
    return res.status(400).json({ error: 'Unable to fetch item.' });
  }
});

const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_USER = process.env.ADMIN_USERNAME;
const ADMIN_PASS = process.env.ADMIN_PASSWORD;
const authenticateAdmin = (req, res, next) => {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    req.admin = payload;
    return next();
  } catch {
    return res.status(403).json({ error: 'Invalid or expired token.' });
  }
};

app.post('/api/admin/login', adminLoginLimit, (req, res) => {
  const username = cleanText(req.body.username, 100);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (username !== ADMIN_USER || password !== ADMIN_PASS) return res.status(401).json({ error: 'Invalid credentials.' });
  return res.json({ token: jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '1h' }) });
});

app.get('/api/admin/items', authenticateAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase.from('items').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return res.json(data);
  } catch (err) {
    console.error('Admin fetch error:', err.message);
    return res.status(500).json({ error: 'Unable to fetch admin items.' });
  }
});

app.patch('/api/admin/items/:id', authenticateAdmin, async (req, res) => {
  try {
    if (!/^[0-9a-fA-F-]{36}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid item ID.' });
    const status = cleanText(req.body.status, 20).toLowerCase();
    if (!ITEM_STATUSES.has(status)) return res.status(400).json({ error: 'Invalid item status.' });
    const { data, error } = await supabase.from('items').update({ status }).eq('id', req.params.id).select();
    if (error) throw error;
    if (!data?.length) return res.status(404).json({ error: 'Item not found.' });
    return res.json({ message: 'Item updated', data: data[0] });
  } catch (err) {
    console.error('Update Error:', err.message);
    return res.status(400).json({ error: 'Unable to update item.' });
  }
});

app.delete('/api/admin/items/:id', authenticateAdmin, async (req, res) => {
  try {
    if (!/^[0-9a-fA-F-]{36}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid item ID.' });
    const { data, error } = await supabase.from('items').delete().eq('id', req.params.id).select();
    if (error) throw error;
    if (!data?.length) return res.status(404).json({ error: 'Item not found.' });
    return res.json({ message: 'Item deleted', data: data[0] });
  } catch (err) {
    console.error('Delete Error:', err.message);
    return res.status(400).json({ error: 'Unable to delete item.' });
  }
});

app.use((err, req, res, next) => {
  console.error('Unhandled request error:', err.message);
  if (err instanceof multer.MulterError || err.message?.includes('Only JPEG')) return res.status(400).json({ error: err.message });
  if (err.message?.includes('CORS')) return res.status(403).json({ error: 'Origin is not allowed.' });
  return res.status(500).json({ error: 'Internal server error.' });
});

app.listen(port, () => console.log(`Server running on port ${port}`));

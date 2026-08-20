const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const { createClient } = require('@supabase/supabase-js');
const path = require('path');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

dotenv.config();

const requiredEnv = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'JWT_SECRET', 'ADMIN_USERNAME', 'ADMIN_PASSWORD'];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);
if (missingEnv.length > 0) {
  throw new Error(`Missing required environment variables: ${missingEnv.join(', ')}`);
}

if (process.env.JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters long.');
}

if (process.env.ADMIN_PASSWORD.length < 12) {
  throw new Error('ADMIN_PASSWORD must be at least 12 characters long.');
}

const app = express();
const port = process.env.PORT || 3000;

// Security-conscious CORS: same-origin requests work without an Origin header;
// cross-origin access must be explicitly allow-listed through CORS_ORIGINS.
const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin is not allowed by CORS.'));
  },
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '1mb' }));

// Basic security headers without adding another runtime dependency.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Serve static frontend files.
app.use(express.static(path.join(__dirname, 'public')));

// Supabase Setup
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

// Lightweight per-instance rate limiter. For multi-instance production deployments,
// replace this with a shared Redis/edge rate limiter.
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

// Prevent unbounded growth in the in-memory limiter.
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [key, entry] of rateLimitStore.entries()) {
    if (entry.windowStart < cutoff) rateLimitStore.delete(key);
  }
}, 15 * 60 * 1000).unref();

const publicWriteLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, keyPrefix: 'public-write' });
const adminLoginLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, keyPrefix: 'admin-login' });

// API Routes
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Backend is running' });
});

// Multer Setup
const allowedImageTypes = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp']
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!allowedImageTypes.has(file.mimetype)) {
      return cb(new Error('Only JPEG, PNG, and WebP images are allowed.'));
    }
    return cb(null, true);
  }
});

const ITEM_TYPES = new Set(['lost', 'found']);
const ITEM_STATUSES = new Set(['active', 'resolved']);

const cleanText = (value, maxLength) => {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, maxLength);
};

const isValidEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const isValidDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

const validateItem = (body) => {
  const type = cleanText(body.type, 10).toLowerCase();
  const title = cleanText(body.title, 120);
  const category = cleanText(body.category, 80);
  const description = cleanText(body.description, 2000);
  const location = cleanText(body.location, 200);
  const date = cleanText(body.date, 10);
  const contact_name = cleanText(body.contact_name, 120);
  const contact_email = cleanText(body.contact_email, 254).toLowerCase();

  if (!ITEM_TYPES.has(type)) return { error: 'Invalid item type.' };
  if (!title || title.length < 2) return { error: 'Title must be between 2 and 120 characters.' };
  if (!category) return { error: 'Category is required.' };
  if (!description || description.length < 5) return { error: 'Description must be at least 5 characters.' };
  if (!location) return { error: 'Location is required.' };
  if (!isValidDate(date)) return { error: 'Invalid item date. Use YYYY-MM-DD.' };
  if (!contact_email || !isValidEmail(contact_email)) return { error: 'A valid contact email is required.' };
  if (contact_name.length > 120) return { error: 'Contact name is too long.' };

  return { value: { type, title, category, description, location, date, contact_name, contact_email } };
};

// Create Item
app.post('/api/items', publicWriteLimit, upload.single('image'), async (req, res) => {
  try {
    const validation = validateItem(req.body);
    if (validation.error) return res.status(400).json({ error: validation.error });

    const { type, title, category, description, location, date, contact_name, contact_email } = validation.value;
    let image_url = cleanText(req.body.image_url, 1000) || null;

    // Handle File Upload to Supabase Storage.
    if (req.file) {
      const extension = allowedImageTypes.get(req.file.mimetype);
      const fileName = `${crypto.randomUUID()}.${extension}`;

      const { error: uploadError } = await supabase.storage
        .from('items-images')
        .upload(fileName, req.file.buffer, {
          contentType: req.file.mimetype,
          upsert: false
        });

      if (uploadError) {
        console.error('Supabase Storage Error:', uploadError.message);
        throw new Error('Image upload failed. Please try again.');
      }

      const { data: publicUrlData } = supabase.storage
        .from('items-images')
        .getPublicUrl(fileName);

      image_url = publicUrlData.publicUrl;
    }

    const { data, error } = await supabase
      .from('items')
      .insert([{
        type,
        title,
        category,
        description,
        location,
        item_date: date,
        contact_name: contact_name || null,
        contact_email,
        image_url,
        status: 'active'
      }])
      .select();

    if (error) throw error;
    return res.status(201).json({ message: 'Item created successfully', data: data[0] });
  } catch (err) {
    console.error('Error creating item:', err.message);
    return res.status(400).json({ error: err.message || 'Unable to create item.' });
  }
});

// List Items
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
      // Keep the search expression restricted to safe characters before placing it
      // into the PostgREST OR filter expression.
      const safeSearch = search.replace(/[^a-zA-Z0-9 _-]/g, ' ').replace(/\s+/g, ' ').trim();
      if (safeSearch) {
        query = query.or(
          `title.ilike.%${safeSearch}%,description.ilike.%${safeSearch}%,location.ilike.%${safeSearch}%,category.ilike.%${safeSearch}%`
        );
      }
    }

    const { data, error } = await query;
    if (error) throw error;

    return res.json(data);
  } catch (err) {
    console.error('Error fetching items:', err.message);
    return res.status(400).json({ error: 'Unable to fetch items.' });
  }
});

// Get Item by ID
app.get('/api/items/:id', async (req, res) => {
  try {
    if (!/^[0-9a-fA-F-]{36}$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid item ID.' });
    }

    const { data, error } = await supabase
      .from('items')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (error?.code === 'PGRST116') return res.status(404).json({ error: 'Item not found.' });
    if (error) throw error;

    return res.json(data);
  } catch (err) {
    console.error('Error fetching item:', err.message);
    return res.status(400).json({ error: 'Unable to fetch item.' });
  }
});

// Admin Auth Middleware
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_USER = process.env.ADMIN_USERNAME;
const ADMIN_PASS = process.env.ADMIN_PASSWORD;

const authenticateAdmin = (req, res, next) => {
  const authHeader = req.headers.authorization || '';
  const [scheme, token] = authHeader.split(' ');

  if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    req.admin = payload;
    return next();
  } catch (err) {
    return res.status(403).json({ error: 'Invalid or expired token.' });
  }
};

// Admin Login
app.post('/api/admin/login', adminLoginLimit, (req, res) => {
  const username = cleanText(req.body.username, 100);
  const password = typeof req.body.password === 'string' ? req.body.password : '';

  if (username !== ADMIN_USER || password !== ADMIN_PASS) {
    return res.status(401).json({ error: 'Invalid credentials.' });
  }

  const token = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '1h' });
  return res.json({ token });
});

// Admin Get All Items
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

// Admin Update Item Status
app.patch('/api/admin/items/:id', authenticateAdmin, async (req, res) => {
  try {
    if (!/^[0-9a-fA-F-]{36}$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid item ID.' });
    }

    const status = cleanText(req.body.status, 20).toLowerCase();
    if (!ITEM_STATUSES.has(status)) return res.status(400).json({ error: 'Invalid item status.' });

    const { data, error } = await supabase
      .from('items')
      .update({ status })
      .eq('id', req.params.id)
      .select();

    if (error) throw error;
    if (!data || data.length === 0) {
      return res.status(404).json({ error: 'Item not found or update blocked by database policy.' });
    }

    return res.json({ message: 'Item updated', data: data[0] });
  } catch (err) {
    console.error('Update Error:', err.message);
    return res.status(400).json({ error: 'Unable to update item.' });
  }
});

// Admin Delete Item
app.delete('/api/admin/items/:id', authenticateAdmin, async (req, res) => {
  try {
    if (!/^[0-9a-fA-F-]{36}$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid item ID.' });
    }

    const { data, error } = await supabase
      .from('items')
      .delete()
      .eq('id', req.params.id)
      .select();

    if (error) throw error;
    if (!data || data.length === 0) {
      return res.status(404).json({ error: 'Item not found or delete blocked by database policy.' });
    }

    return res.json({ message: 'Item deleted', data: data[0] });
  } catch (err) {
    console.error('Delete Error:', err.message);
    return res.status(400).json({ error: 'Unable to delete item.' });
  }
});

// Centralized fallback error handler.
app.use((err, req, res, next) => {
  console.error('Unhandled request error:', err.message);
  if (err instanceof multer.MulterError || err.message?.includes('Only JPEG')) {
    return res.status(400).json({ error: err.message });
  }
  if (err.message?.includes('CORS')) {
    return res.status(403).json({ error: 'Origin is not allowed.' });
  }
  return res.status(500).json({ error: 'Internal server error.' });
});

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});

# Campus Lost & Found System

A college-focused lost-and-found web application built with Node.js, Express and Supabase.

## Architecture

```text
Browser
  -> Express API
      -> Supabase PostgreSQL
      -> Supabase Storage

Admin Browser
  -> JWT-protected Express admin API
```

## Features

- Report lost and found items
- Browse and search listings
- Item details with optional images
- Admin authentication
- Admin status updates and deletion
- Supabase PostgreSQL persistence
- Supabase Storage image uploads
- API validation and abuse protection

## Local setup

1. Install Node.js 20+.
2. Run `npm ci`.
3. Copy `.env.example` to `.env`.
4. Configure every required environment variable.
5. Apply `schema.sql` to the Supabase project.
6. Configure the `items-images` storage bucket and its policies in Supabase.
7. Run `npm start`.

## Required environment variables

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY` (server-only; never expose it in frontend code)
- `JWT_SECRET` (32+ random characters)
- `ADMIN_USERNAME`
- `ADMIN_PASSWORD` (12+ characters)
- `CORS_ORIGINS`
- `PORT` (optional)

## Security notes

- Never commit `.env` or real credentials.
- The service-role key bypasses Supabase RLS and must only be used on the trusted server.
- Public item creation is intentionally supported, but the API applies validation and rate limiting.
- Admin tokens expire after one hour.
- Production deployments should use a shared/edge rate limiter when multiple instances are running.

## CI

GitHub Actions runs dependency installation, Node syntax validation and a high-severity npm audit on pushes and pull requests.

## Deployment

The project includes a Vercel configuration. Set all required environment variables in the deployment platform before starting the service.

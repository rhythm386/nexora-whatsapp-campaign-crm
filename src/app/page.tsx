import { redirect } from 'next/navigation'

export const dynamic = 'force-dynamic'

export default function RootPage() {
  const hasSupabaseConfig =
    Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL) &&
    Boolean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)

  if (!hasSupabaseConfig) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="w-full max-w-lg rounded-lg border border-border bg-card p-6 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wider text-primary">
            NEXORA — WhatsApp Campaign Manager
          </p>
          <h1 className="mt-2 text-xl font-semibold text-foreground">
            Environment configuration required
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Supabase environment variables are not configured yet. Create{' '}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
              .env.local
            </code>{' '}
            from{' '}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
              .env.example
            </code>{' '}
            and restart the dev server.
          </p>
          <div className="mt-4 rounded-md border border-border bg-muted/50 p-3 font-mono text-xs text-foreground space-y-1">
            <div>NEXT_PUBLIC_SUPABASE_URL=...</div>
            <div>NEXT_PUBLIC_SUPABASE_ANON_KEY=...</div>
            <div>SUPABASE_SERVICE_ROLE_KEY=...</div>
            <div>ENCRYPTION_KEY=...</div>
            <div>META_APP_SECRET=...</div>
          </div>
          <p className="mt-4 text-xs text-muted-foreground">
            Find your Supabase URL and keys under Supabase Dashboard → Project
            Settings → API, then restart{' '}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
              npm run dev
            </code>
            .
          </p>
        </div>
      </main>
    )
  }

  redirect('/dashboard')
}

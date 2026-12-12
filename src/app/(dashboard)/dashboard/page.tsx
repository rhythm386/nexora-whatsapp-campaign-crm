'use client'

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  AlertCircle,
  ArrowRight,
  BarChart3,
  CheckCheck,
  Eye,
  FileText,
  Loader2,
  Plus,
  Radio,
  Send,
  Settings,
  Users,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'

import { createClient } from '@/lib/supabase/client'
import { useAuth } from '@/hooks/use-auth'
import { getBroadcastStatus } from '@/lib/broadcast-status'
import type { Broadcast } from '@/types'
import { Button, buttonVariants } from '@/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  browserTimeZone,
  DEFAULT_OVERVIEW_RANGE,
  loadOverview,
  needsSetup,
  type DashboardOverview,
} from '@/lib/dashboard/overview'
import { SetupChecklist } from '@/components/dashboard/setup-checklist'

function pct(num: number, den: number): string {
  if (!den) return '0%'
  return `${Math.round((num / den) * 100)}%`
}

export default function DashboardPage() {
  return (
    <Suspense fallback={null}>
      <DashboardPageInner />
    </Suspense>
  )
}

function DashboardPageInner() {
  const t = useTranslations('Dashboard.overview')
  const { profile } = useAuth()

  const [totalContacts, setTotalContacts] = useState<number>(0)
  const [broadcasts, setBroadcasts] = useState<Broadcast[]>([])
  const [setup, setSetup] = useState<DashboardOverview['setup'] | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    setFailed(false)
    try {
      const supabase = createClient()
      const [contactsRes, broadcastsRes, overviewRes] = await Promise.all([
        supabase.from('contacts').select('id', { count: 'exact', head: true }),
        supabase
          .from('broadcasts')
          .select('*')
          .order('created_at', { ascending: false }),
        loadOverview(supabase, DEFAULT_OVERVIEW_RANGE, browserTimeZone()).catch(() => null),
      ])

      if (contactsRes.error) throw contactsRes.error
      if (broadcastsRes.error) throw broadcastsRes.error

      setTotalContacts(contactsRes.count ?? 0)
      setBroadcasts(broadcastsRes.data ?? [])
      if (overviewRes) setSetup(overviewRes.setup)
    } catch (err) {
      console.error('[dashboard] load failed:', err)
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const metrics = useMemo(() => {
    return broadcasts.reduce(
      (acc, b) => {
        acc.totalCampaigns += 1
        acc.sent += b.sent_count ?? 0
        acc.delivered += b.delivered_count ?? 0
        acc.read += b.read_count ?? 0
        acc.failed += b.failed_count ?? 0
        return acc
      },
      { totalCampaigns: 0, sent: 0, delivered: 0, read: 0, failed: 0 },
    )
  }, [broadcasts])

  const recentCampaigns = useMemo(() => broadcasts.slice(0, 6), [broadcasts])

  const chartData = useMemo(() => {
    return broadcasts
      .slice(0, 6)
      .reverse()
      .map((b) => ({
        name: b.name.length > 14 ? `${b.name.slice(0, 14)}…` : b.name,
        Sent: b.sent_count ?? 0,
        Delivered: b.delivered_count ?? 0,
        Read: b.read_count ?? 0,
        Failed: b.failed_count ?? 0,
      }))
  }, [broadcasts])

  if (failed && !loading) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-card py-16 text-center">
        <p className="text-sm text-muted-foreground">{t('loadFailed')}</p>
        <Button variant="outline" size="sm" onClick={refresh}>
          {t('retry')}
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Header & Quick Actions */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {profile?.full_name ? `Welcome back, ${profile.full_name}` : 'Campaign Overview'}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Monitor your WhatsApp campaign reach, delivery performance, and audience growth.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/contacts"
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            <Users className="size-4" />
            Import Contacts
          </Link>
          <Link
            href="/templates"
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            <FileText className="size-4" />
            Templates
          </Link>
          <Link
            href="/broadcasts/new"
            className={buttonVariants({ size: 'sm' })}
          >
            <Plus className="size-4" />
            New Campaign
          </Link>
        </div>
      </div>

      {setup && needsSetup(setup) && <SetupChecklist setup={setup} />}

      {/* 6 Core Campaign KPIs */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Total Contacts</span>
            <Users className="size-4 text-primary" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {loading ? '—' : totalContacts.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">Saved recipients</p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Total Campaigns</span>
            <Radio className="size-4 text-primary" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {loading ? '—' : metrics.totalCampaigns.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">Created broadcasts</p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Messages Sent</span>
            <Send className="size-4 text-primary" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {loading ? '—' : metrics.sent.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">Dispatched to Meta</p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Delivered</span>
            <CheckCheck className="size-4 text-status-good" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {loading ? '—' : metrics.delivered.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {loading ? '—' : `${pct(metrics.delivered, metrics.sent)} of sent`}
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Read</span>
            <Eye className="size-4 text-primary" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {loading ? '—' : metrics.read.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {loading ? '—' : `${pct(metrics.read, metrics.delivered)} of delivered`}
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Failed</span>
            <AlertCircle className="size-4 text-status-critical" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {loading ? '—' : metrics.failed.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">Delivery errors</p>
        </div>
      </div>

      {/* Main Content: Performance Chart + Recent Campaigns */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader>
            <CardTitle>Campaign Performance Overview</CardTitle>
            <CardDescription>
              Sent, delivered, read, and failed counts across recent campaigns
            </CardDescription>
            <CardAction>
              <Link
                href="/reports"
                className={buttonVariants({ variant: 'ghost', size: 'sm' })}
              >
                Full reports
                <ArrowRight className="size-3.5" />
              </Link>
            </CardAction>
          </CardHeader>
          <CardContent>
            {loading ? (
              <div className="flex h-64 items-center justify-center">
                <Loader2 className="size-6 animate-spin text-primary" />
              </div>
            ) : chartData.length === 0 ? (
              <div className="flex h-64 flex-col items-center justify-center rounded-md border border-dashed border-border text-center">
                <BarChart3 className="size-8 text-muted-foreground" />
                <p className="mt-2 text-sm font-medium text-foreground">
                  No campaign performance data yet
                </p>
                <p className="mt-1 max-w-xs text-xs text-muted-foreground">
                  Send your first WhatsApp campaign to visualize delivery and read rates here.
                </p>
                <Link
                  href="/broadcasts/new"
                  className={buttonVariants({ size: 'sm', className: 'mt-4' })}
                >
                  Create Campaign
                </Link>
              </div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                    <XAxis
                      dataKey="name"
                      tick={{ fontSize: 12, fill: 'var(--muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fontSize: 12, fill: 'var(--muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                      allowDecimals={false}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'var(--popover)',
                        borderColor: 'var(--border)',
                        borderRadius: '8px',
                        fontSize: '12px',
                      }}
                    />
                    <Bar dataKey="Sent" fill="var(--chart-3)" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="Delivered" fill="var(--primary)" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="Read" fill="var(--chart-2)" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="Failed" fill="var(--destructive)" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Recent Campaigns</CardTitle>
            <CardDescription>
              Latest WhatsApp broadcasts and their delivery status
            </CardDescription>
            <CardAction>
              <Link
                href="/broadcasts"
                className={buttonVariants({ variant: 'ghost', size: 'sm' })}
              >
                View all
                <ArrowRight className="size-3.5" />
              </Link>
            </CardAction>
          </CardHeader>
          <CardContent>
            {loading ? (
              <div className="flex h-64 items-center justify-center">
                <Loader2 className="size-6 animate-spin text-primary" />
              </div>
            ) : recentCampaigns.length === 0 ? (
              <div className="flex h-64 flex-col items-center justify-center rounded-md border border-dashed border-border text-center">
                <Radio className="size-8 text-muted-foreground" />
                <p className="mt-2 text-sm font-medium text-foreground">
                  No campaigns yet
                </p>
                <p className="mt-1 max-w-xs text-xs text-muted-foreground">
                  Select an approved template and audience to launch your first campaign.
                </p>
                <Link
                  href="/broadcasts/new"
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: 'mt-4' })}
                >
                  Start a campaign
                </Link>
              </div>
            ) : (
              <ul className="divide-y divide-border">
                {recentCampaigns.map((b) => {
                  const status = getBroadcastStatus(b.status)
                  return (
                    <li key={b.id}>
                      <Link
                        href={`/broadcasts/${b.id}`}
                        className="flex items-center justify-between gap-3 py-3 transition-colors hover:bg-muted/40 rounded-md px-2 -mx-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-foreground">
                            {b.name}
                          </p>
                          <p className="mt-0.5 truncate text-xs text-muted-foreground">
                            {b.template_name} · {(b.total_recipients ?? 0).toLocaleString()} recipients
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-3">
                          <div className="hidden text-right text-xs tabular-nums sm:block">
                            <p className="font-medium text-foreground">
                              {pct(b.delivered_count ?? 0, b.sent_count ?? 0)} deliv.
                            </p>
                            <p className="text-muted-foreground">
                              {pct(b.read_count ?? 0, b.delivered_count ?? 0)} read
                            </p>
                          </div>
                          <span
                            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${status.classes}`}
                          >
                            {status.label}
                          </span>
                        </div>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Quick Actions Strip */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Link
          href="/contacts"
          className="flex items-center justify-between rounded-lg border border-border bg-card p-4 transition-colors hover:bg-muted/40"
        >
          <div>
            <p className="text-sm font-medium text-foreground">Manage Audience</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Add contacts manually or import via CSV
            </p>
          </div>
          <Users className="size-5 text-primary" />
        </Link>
        <Link
          href="/templates"
          className="flex items-center justify-between rounded-lg border border-border bg-card p-4 transition-colors hover:bg-muted/40"
        >
          <div>
            <p className="text-sm font-medium text-foreground">WhatsApp Templates</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Sync and submit approved Meta templates
            </p>
          </div>
          <FileText className="size-5 text-primary" />
        </Link>
        <Link
          href="/settings?tab=whatsapp"
          className="flex items-center justify-between rounded-lg border border-border bg-card p-4 transition-colors hover:bg-muted/40"
        >
          <div>
            <p className="text-sm font-medium text-foreground">WhatsApp API Setup</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Configure Phone ID, WABA, and webhooks
            </p>
          </div>
          <Settings className="size-5 text-primary" />
        </Link>
      </div>
    </div>
  )
}

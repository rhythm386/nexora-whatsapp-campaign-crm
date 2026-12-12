"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import type { Broadcast } from "@/types";
import { getBroadcastStatus } from "@/lib/broadcast-status";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  BarChart3,
  CheckCheck,
  Download,
  Eye,
  AlertCircle,
  Loader2,
  Radio,
  Send,
} from "lucide-react";

function pct(num: number, den: number): string {
  if (!den) return "0%";
  return `${Math.round((num / den) * 100)}%`;
}

export default function ReportsPage() {
  const [broadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const supabase = createClient();
        const { data, error: fetchError } = await supabase
          .from("broadcasts")
          .select("*")
          .order("created_at", { ascending: false });

        if (fetchError) throw fetchError;
        if (!cancelled) setBroadcasts(data ?? []);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to load campaign reports",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const totals = useMemo(() => {
    return broadcasts.reduce(
      (acc, b) => {
        acc.campaigns += 1;
        acc.recipients += b.total_recipients ?? 0;
        acc.sent += b.sent_count ?? 0;
        acc.delivered += b.delivered_count ?? 0;
        acc.read += b.read_count ?? 0;
        acc.failed += b.failed_count ?? 0;
        return acc;
      },
      { campaigns: 0, recipients: 0, sent: 0, delivered: 0, read: 0, failed: 0 },
    );
  }, [broadcasts]);

  function handleExportCsv() {
    const header = [
      "Campaign",
      "Template",
      "Status",
      "Recipients",
      "Sent",
      "Delivered",
      "Read",
      "Failed",
      "Created At",
    ];
    const rows = broadcasts.map((b) => [
      `"${(b.name || "").replace(/"/g, '""')}"`,
      `"${(b.template_name || "").replace(/"/g, '""')}"`,
      b.status,
      String(b.total_recipients ?? 0),
      String(b.sent_count ?? 0),
      String(b.delivered_count ?? 0),
      String(b.read_count ?? 0),
      String(b.failed_count ?? 0),
      b.created_at,
    ]);
    const csv = [header.join(","), ...rows.map((r) => r.join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `nexora-campaign-reports-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Campaign Reports
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Delivery, read, and failure performance across your WhatsApp campaigns.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleExportCsv}
            disabled={loading || broadcasts.length === 0}
          >
            <Download className="size-4" />
            Export CSV
          </Button>
          <Link
            href="/broadcasts/new"
            className={buttonVariants({ size: "sm" })}
          >
            <Radio className="size-4" />
            New Campaign
          </Link>
        </div>
      </div>

      {/* Aggregate summary */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Messages Sent</span>
            <Send className="size-4 text-primary" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {totals.sent.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Across {totals.campaigns.toLocaleString()} campaigns
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Delivered</span>
            <CheckCheck className="size-4 text-primary" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {totals.delivered.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {pct(totals.delivered, totals.sent)} delivery rate
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Read</span>
            <Eye className="size-4 text-primary" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {totals.read.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {pct(totals.read, totals.delivered)} read rate
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Failed</span>
            <AlertCircle className="size-4 text-destructive" />
          </div>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
            {totals.failed.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {pct(totals.failed, totals.recipients)} failure rate
          </p>
        </div>
      </div>

      {/* Per-campaign breakdown */}
      {loading ? (
        <div className="flex h-48 items-center justify-center rounded-lg border border-border bg-card">
          <Loader2 className="size-6 animate-spin text-primary" />
        </div>
      ) : error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-6 text-sm text-destructive">
          {error}
        </div>
      ) : broadcasts.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-card py-14 text-center">
          <BarChart3 className="size-8 text-muted-foreground" />
          <h2 className="mt-3 text-base font-medium text-foreground">
            No campaign reports yet
          </h2>
          <p className="mt-1 max-w-sm text-sm text-muted-foreground">
            Launch your first WhatsApp campaign to track sent, delivered, read, and failed metrics here.
          </p>
          <Link
            href="/broadcasts/new"
            className={buttonVariants({ size: "sm", className: "mt-4" })}
          >
            Create Campaign
          </Link>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="border-border hover:bg-transparent">
                <TableHead>Campaign</TableHead>
                <TableHead>Template</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Sent</TableHead>
                <TableHead className="text-right">Delivered</TableHead>
                <TableHead className="text-right">Read</TableHead>
                <TableHead className="text-right">Failed</TableHead>
                <TableHead className="text-right">Details</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {broadcasts.map((b) => {
                const statusInfo = getBroadcastStatus(b.status);
                return (
                  <TableRow key={b.id} className="border-border">
                    <TableCell className="font-medium text-foreground">
                      {b.name}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {b.template_name}
                    </TableCell>
                    <TableCell>
                      <span
                        className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${statusInfo.classes}`}
                      >
                        {statusInfo.label}
                      </span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {(b.sent_count ?? 0).toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {(b.delivered_count ?? 0).toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {(b.read_count ?? 0).toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-destructive">
                      {(b.failed_count ?? 0).toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right">
                      <Link
                        href={`/broadcasts/${b.id}`}
                        className={buttonVariants({
                          variant: "ghost",
                          size: "sm",
                        })}
                      >
                        View
                      </Link>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

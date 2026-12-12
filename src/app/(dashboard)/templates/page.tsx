"use client";

import { TemplateManager } from "@/components/settings/template-manager";

/**
 * Top-level Templates route for NEXORA MVP.
 * Reuses the existing Meta-synced TemplateManager component without
 * duplicating template API or validation logic.
 */
export default function TemplatesPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Templates
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Sync, create, and manage approved WhatsApp message templates for your campaigns.
        </p>
      </div>
      <TemplateManager />
    </div>
  );
}

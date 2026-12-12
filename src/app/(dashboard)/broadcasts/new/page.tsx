'use client';

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { toast } from 'sonner';
import type { Contact, MessageTemplate } from '@/types';
import { Step1ChooseTemplate } from '@/components/broadcasts/step1-choose-template';
import { Step2SelectAudience } from '@/components/broadcasts/step2-select-audience';
import { Step3Personalize } from '@/components/broadcasts/step3-personalize';
import { Step4ScheduleSend } from '@/components/broadcasts/step4-schedule-send';
import { useBroadcastSending } from '@/hooks/use-broadcast-sending';
import {
  resolveAudienceContacts,
  type AudienceConfig,
} from '@/lib/broadcast-audience';
import { fetchAllInChunks } from '@/lib/supabase/paged-query';
import { resolveScheduledRecipientParams } from '@/lib/whatsapp/schedule-variables';
import { Check, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

const steps = [
  { label: 'template', key: 'template' },
  { label: 'audience', key: 'audience' },
  { label: 'personalize', key: 'personalize' },
  { label: 'send', key: 'send' },
] as const;

type VariableMapping = {
  type: 'static' | 'field' | 'custom_field';
  value: string;
};

export default function NewBroadcastPage() {
  return (
    <Suspense fallback={null}>
      <NewBroadcastPageInner />
    </Suspense>
  );
}

function NewBroadcastPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const draftIdParam = searchParams.get('draft');
  const t = useTranslations('Broadcasts.new');
  const { accountId } = useAuth();
  const { createAndSendBroadcast, isProcessing, progress } =
    useBroadcastSending();

  const [draftId, setDraftId] = useState<string | null>(draftIdParam);
  const [loadingDraft, setLoadingDraft] = useState<boolean>(
    Boolean(draftIdParam),
  );
  const [scheduling, setScheduling] = useState(false);

  const [currentStep, setCurrentStep] = useState(0);
  const [template, setTemplate] = useState<MessageTemplate | null>(null);
  const [audience, setAudience] = useState<AudienceConfig>({ type: 'all' });
  const [variables, setVariables] = useState<Record<string, VariableMapping>>(
    {},
  );
  const [headerMediaUrl, setHeaderMediaUrl] = useState('');
  const [name, setName] = useState('');

  useEffect(() => {
    if (!draftIdParam || !accountId) {
      setLoadingDraft(false);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const supabase = createClient();
        const { data: draft, error: draftErr } = await supabase
          .from('broadcasts')
          .select('*')
          .eq('id', draftIdParam)
          .eq('account_id', accountId)
          .eq('status', 'draft')
          .maybeSingle();

        if (draftErr || !draft) {
          toast.error('Draft not found or already sent');
          router.replace('/broadcasts');
          return;
        }

        const { data: tpl } = await supabase
          .from('message_templates')
          .select('*')
          .eq('account_id', accountId)
          .eq('name', draft.template_name)
          .eq('language', draft.template_language ?? 'en_US')
          .maybeSingle();

        if (cancelled) return;

        setDraftId(draft.id);
        setName(draft.name ?? '');
        if (tpl) setTemplate(tpl as MessageTemplate);
        if (draft.audience_filter && typeof draft.audience_filter === 'object') {
          setAudience(draft.audience_filter as AudienceConfig);
        }
        if (
          draft.template_variables &&
          typeof draft.template_variables === 'object'
        ) {
          setVariables(
            draft.template_variables as Record<string, VariableMapping>,
          );
        }
        if (typeof draft.header_media_url === 'string') {
          setHeaderMediaUrl(draft.header_media_url);
        }
      } catch {
        if (!cancelled) toast.error('Failed to load draft');
      } finally {
        if (!cancelled) setLoadingDraft(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [draftIdParam, accountId, router]);

  async function handleSend() {
    if (!template) return;

    try {
      const { broadcastId, interruption } = await createAndSendBroadcast({
        name,
        template,
        audience: {
          type: audience.type,
          tagIds: audience.tagIds,
          customField: audience.customField,
          csvContacts: audience.csvContacts,
          excludeTagIds: audience.excludeTagIds,
          countryCode: audience.countryCode,
        },
        variables,
        headerMediaUrl,
      });

      if (draftId) {
        const supabase = createClient();
        await supabase
          .from('broadcasts')
          .delete()
          .eq('id', draftId)
          .eq('status', 'draft');
      }

      if (interruption === 'lease_lost') toast.warning(t('toastSendTakenOver'));
      if (interruption === 'lease_error') toast.error(t('toastSendInterrupted'));
      router.push(`/broadcasts/${broadcastId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : t('broadcastFailed');
      console.error('Broadcast failed:', err);
      toast.error(message);
    }
  }

  async function handleSchedule(
    scheduledLocal: string,
    scheduledTimezone: string,
  ) {
    if (!template || !name.trim() || !accountId) return;
    setScheduling(true);

    try {
      const supabase = createClient();
      const resolvedContacts: Contact[] = await resolveAudienceContacts(
        supabase,
        audience,
        async (csvRows) => {
          const phones = csvRows.map((c) => c.phone);
          const { data } = await supabase
            .from('contacts')
            .select('*')
            .eq('account_id', accountId)
            .in('phone', phones);
          return (data ?? []) as Contact[];
        },
      );

      if (resolvedContacts.length === 0) {
        toast.error('No contacts matched the selected audience');
        return;
      }

      const customFieldIds = Object.values(variables)
        .filter((m) => m.type === 'custom_field' && m.value)
        .map((m) => m.value);

      const customValuesByContact = new Map<string, Map<string, string>>();
      if (customFieldIds.length > 0) {
        const contactIds = resolvedContacts.map((c) => c.id);
        const rows = await fetchAllInChunks<
          {
            contact_id: string;
            custom_field_id: string;
            value: string | null;
          },
          string
        >(contactIds, (slice, from, to) =>
          supabase
            .from('contact_custom_values')
            .select('contact_id, custom_field_id, value')
            .in('contact_id', slice)
            .in('custom_field_id', customFieldIds)
            .range(from, to),
        );
        for (const row of rows) {
          if (row.value == null) continue;
          let map = customValuesByContact.get(row.contact_id);
          if (!map) {
            map = new Map();
            customValuesByContact.set(row.contact_id, map);
          }
          map.set(row.custom_field_id, row.value);
        }
      }

      const resolvedParams = resolveScheduledRecipientParams({
        template,
        variables,
        contacts: resolvedContacts,
        customValuesByContact,
      });
      if (!resolvedParams.ok) {
        toast.error(resolvedParams.error);
        return;
      }
      const recipients = resolvedParams.recipients;

      const res = await fetch('/api/whatsapp/broadcast/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          draft_id: draftId,
          name: name.trim(),
          template_name: template.name,
          template_language: template.language ?? 'en_US',
          template_variables: variables,
          audience_filter: audience,
          header_media_url: headerMediaUrl.trim() || null,
          scheduled_local: scheduledLocal,
          scheduled_timezone: scheduledTimezone,
          recipients,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to schedule campaign');
        return;
      }

      toast.success('Campaign scheduled');
      router.push(`/broadcasts/${data.broadcast_id}`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to schedule campaign',
      );
    } finally {
      setScheduling(false);
    }
  }

  async function handleSaveDraft() {
    if (!template || !name.trim()) {
      toast.error(t('toastGiveName'));
      return;
    }

    if (draftId) {
      const res = await fetch(`/api/whatsapp/broadcast/${draftId}/draft`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          template_name: template.name,
          template_language: template.language ?? 'en_US',
          template_variables: variables,
          audience_filter: audience,
          header_media_url: headerMediaUrl.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(
          t('toastFailedDraft', { error: data.error || 'Update failed' }),
        );
        return;
      }
      toast.success('Draft updated');
      router.push('/broadcasts');
      return;
    }

    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      toast.error(t('toastNotSignedIn'));
      return;
    }
    if (!accountId) {
      toast.error(t('toastNotLinked'));
      return;
    }

    const { error } = await supabase.from('broadcasts').insert({
      user_id: user.id,
      account_id: accountId,
      name: name.trim(),
      template_name: template.name,
      template_language: template.language ?? 'en_US',
      template_variables: variables,
      audience_filter: audience,
      header_media_url: headerMediaUrl.trim() || null,
      status: 'draft',
      total_recipients: 0,
      sent_count: 0,
      delivered_count: 0,
      read_count: 0,
      replied_count: 0,
      failed_count: 0,
    });

    if (error) {
      toast.error(t('toastFailedDraft', { error: error.message }));
      return;
    }
    toast.success(t('toastDraftSaved'));
    router.push('/broadcasts');
  }

  if (loadingDraft) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  const busy = isProcessing || scheduling;

  return (
    <div className="mx-auto max-w-3xl space-y-8">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-foreground">
          {draftId ? 'Edit Campaign Draft' : t('title')}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      {/* Step Indicator */}
      <div className="flex items-center justify-between">
        {steps.map((step, index) => {
          const isActive = index === currentStep;
          const isCompleted = index < currentStep;

          return (
            <div key={step.key} className="flex flex-1 items-center">
              <div className="flex items-center gap-2">
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-medium transition-all ${
                    isCompleted
                      ? 'bg-primary text-primary-foreground'
                      : isActive
                        ? 'border-2 border-primary bg-primary/10 text-primary'
                        : 'border border-border bg-muted text-muted-foreground'
                  }`}
                >
                  {isCompleted ? <Check className="h-4 w-4" /> : index + 1}
                </div>
                <span
                  className={`hidden text-sm font-medium sm:block ${
                    isActive
                      ? 'text-foreground'
                      : isCompleted
                        ? 'text-primary'
                        : 'text-muted-foreground'
                  }`}
                >
                  {t(`steps.${step.label}`)}
                </span>
              </div>
              {index < steps.length - 1 && (
                <div
                  className={`mx-3 h-px flex-1 ${
                    index < currentStep ? 'bg-primary' : 'bg-muted'
                  }`}
                />
              )}
            </div>
          );
        })}
      </div>

      {/* Step Content */}
      <div className="relative min-h-[400px]">
        <div
          className="transition-all duration-300 ease-in-out"
          style={{
            opacity: busy ? 0.6 : 1,
            pointerEvents: busy ? 'none' : 'auto',
          }}
        >
          {currentStep === 0 && (
            <Step1ChooseTemplate
              selectedTemplate={template}
              onSelect={setTemplate}
              onNext={() => setCurrentStep(1)}
              onBack={() => router.push('/broadcasts')}
            />
          )}
          {currentStep === 1 && (
            <Step2SelectAudience
              audience={audience}
              onUpdate={setAudience}
              onNext={() => setCurrentStep(2)}
              onBack={() => setCurrentStep(0)}
            />
          )}
          {currentStep === 2 && template && (
            <Step3Personalize
              template={template}
              variables={variables}
              onUpdate={setVariables}
              headerMediaUrl={headerMediaUrl}
              onHeaderMediaUrlChange={setHeaderMediaUrl}
              onNext={() => setCurrentStep(3)}
              onBack={() => setCurrentStep(1)}
            />
          )}
          {currentStep === 3 && template && (
            <Step4ScheduleSend
              name={name}
              onNameChange={setName}
              template={template}
              audience={audience}
              onSend={handleSend}
              onSchedule={handleSchedule}
              onSaveDraft={handleSaveDraft}
              isEditingDraft={Boolean(draftId)}
              onBack={() => setCurrentStep(2)}
              isProcessing={busy}
              progress={progress}
            />
          )}
        </div>
      </div>
    </div>
  );
}

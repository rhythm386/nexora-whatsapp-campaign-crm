import { contactVariableValue } from '@/lib/broadcast-variables';
import { extractTemplateVariables } from '@/lib/whatsapp/template-validators';
import type { Contact, MessageTemplate } from '@/types';

export type ScheduleVariableMapping = {
  type: 'static' | 'field' | 'custom_field';
  value: string;
};

export interface ScheduledRecipientPayload {
  contact_id: string;
  phone: string;
  params: string[];
}

export type ResolveScheduledParamsResult =
  | { ok: true; recipients: ScheduledRecipientPayload[] }
  | { ok: false; error: string };

/**
 * Resolve and validate template body variables for every recipient before
 * scheduling a campaign.
 *
 * - Supports `static`, `field`, and `custom_field` mappings.
 * - Never silently substitutes empty strings for missing required
 *   template variables: returns `{ ok: false, error }` naming the
 *   missing placeholder and contact.
 */
export function resolveScheduledRecipientParams(input: {
  template: Pick<MessageTemplate, 'body_text'>;
  variables: Record<string, ScheduleVariableMapping>;
  contacts: readonly Contact[];
  customValuesByContact: ReadonlyMap<string, ReadonlyMap<string, string>>;
}): ResolveScheduledParamsResult {
  const requiredKeys = extractTemplateVariables(input.template.body_text);
  const recipients: ScheduledRecipientPayload[] = [];

  for (const contact of input.contacts) {
    const params: string[] = [];

    for (const key of requiredKeys) {
      const mapping = input.variables[key];
      if (!mapping) {
        return {
          ok: false,
          error: `Missing mapping for required template variable {{${key}}}`,
        };
      }

      let resolved = '';
      if (mapping.type === 'static') {
        resolved = mapping.value ?? '';
      } else if (mapping.type === 'field') {
        resolved = contactVariableValue(contact, mapping.value) ?? '';
      } else if (mapping.type === 'custom_field') {
        resolved =
          input.customValuesByContact.get(contact.id)?.get(mapping.value) ??
          '';
      }

      if (!resolved.trim()) {
        const label = contact.name?.trim() || contact.phone || contact.id;
        return {
          ok: false,
          error: `Missing value for template variable {{${key}}} on contact ${label}`,
        };
      }

      params.push(resolved);
    }

    recipients.push({
      contact_id: contact.id,
      phone: contact.phone,
      params,
    });
  }

  return { ok: true, recipients };
}

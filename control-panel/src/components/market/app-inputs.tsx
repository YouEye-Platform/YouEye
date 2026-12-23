'use client';

/**
 * The values the owner types for an app (manifest `inputs:`): API keys, client IDs and secrets only the owner has.
 *
 * - `InputFields`: one field per input, for the install dialog, the update prompt and Settings. A secret input is a
 *   password field; help is the app's own words with its address filled in; "Where to get it" opens the publisher's
 *   page in a new tab. An optional input shows its default as the placeholder.
 * - `AppInputs`: Settings → Apps → the app. A secret value is never shown again (only that it is saved); a change
 *   restarts the app.
 */

import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AppSection, groupClass } from '@/components/settings-shell/app-section';
import { answerLost, notYet, UNREAD, useLostAnswer, useReads, useWhileWaiting } from '@/components/settings-shell/section-reads';
import { authenticatedFetch } from '@/lib/api-client';
import { checkInputValue, InputValueError, resolveInputHelp, type InputHelpContext, type InputPrompt } from '@/lib/market/app-format/inputs';
import type { InputView } from '@/lib/market/app-inputs';

/** The values typed so far, by input name. */
export type InputValues = Record<string, string>;

/** The required inputs without a value (the install or update waits for them). */
export function missingInputs(inputs: readonly InputPrompt[] | undefined, values: InputValues): InputPrompt[] {
  return (inputs ?? []).filter((input) => input.required && !values[input.name]?.trim());
}

/** The kinds of value the box refuses: a line break or control character, a backslash or leading quote, over 4096 bytes. */
export type InputProblemKind = 'line' | 'chars' | 'long';

/** The first value the box would refuse, and why. */
export function inputProblem(values: InputValues): { name: string; kind: InputProblemKind } | null {
  for (const [name, value] of Object.entries(values)) {
    try {
      checkInputValue(value, name);
    } catch (error) {
      if (error instanceof InputValueError) {
        return { name, kind: /bytes/.test(error.message) ? 'long' : /backslash/.test(error.message) ? 'chars' : 'line' };
      }
      throw error;
    }
  }
  return null;
}

/** The problem in the owner's language, naming the field by its label. */
export function useInputProblemText() {
  const t = useTranslations('marketStore');
  return (problem: { name: string; kind: InputProblemKind } | null, inputs: readonly InputPrompt[]) => {
    if (!problem) return '';
    const label = inputs.find((input) => input.name === problem.name)?.label ?? problem.name;
    if (problem.kind === 'long') return t('inputs.invalidLong', { label });
    return problem.kind === 'chars' ? t('inputs.invalidChars', { label }) : t('inputs.invalidLine', { label });
  };
}

/** Only the values typed (trimmed, empty ones left out): what the install and update requests send. */
export function typedInputs(values: InputValues): InputValues {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
}

export function InputFields({ inputs, values, onChange, help, idPrefix, saved, disabled }: {
  inputs: readonly (InputPrompt & { set?: boolean })[];
  values: InputValues;
  onChange: (name: string, value: string) => void;
  /** The app's address and the box's name, for the help text. */
  help: InputHelpContext;
  idPrefix: string;
  /** Settings: the inputs that already have a value (a secret one's field stays empty). */
  saved?: boolean;
  disabled?: boolean;
}) {
  const t = useTranslations('marketStore');
  return (
    <div className="space-y-4">
      {inputs.map((input) => {
        const id = `${idPrefix}-${input.name}`;
        const value = values[input.name] ?? '';
        const helpText = input.help ? resolveInputHelp(input.help, help) : '';
        const placeholder = input.secret && saved && input.set
          ? t('inputs.secretSaved')
          : input.default ? t('inputs.defaultValue', { value: input.default }) : undefined;
        const describedBy = helpText ? `${id}-help` : undefined;
        return (
          <div key={input.name} className="min-w-0 space-y-1.5">
            <Label htmlFor={id} className="flex flex-wrap items-baseline gap-x-2">
              <span>{input.label}</span>
              {!input.required && <span className="text-xs font-normal text-muted-foreground">{t('inputs.optional')}</span>}
            </Label>
            <Input id={id} name={input.name} value={value} disabled={disabled}
              type={input.secret ? 'password' : 'text'}
              autoComplete={input.secret ? 'new-password' : 'off'} spellCheck={false} autoCapitalize="off" autoCorrect="off"
              required={input.required && !(saved && input.set)}
              placeholder={placeholder} aria-describedby={describedBy}
              onChange={(event) => onChange(input.name, event.target.value)} />
            {(helpText || input.link) && (
              <p id={describedBy} className="text-[13px] leading-relaxed text-muted-foreground">
                {helpText}
                {input.link && (
                  <>
                    {helpText ? ' ' : ''}
                    <a href={input.link} target="_blank" rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-primary underline-offset-2 hover:underline">
                      {t('inputs.whereToGet')}<ExternalLink className="size-3.5" aria-hidden />
                      <span className="sr-only">{t('inputs.newTab')}</span>
                    </a>
                  </>
                )}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Settings → Apps → the app: its values. Nothing is shown for an app that asks for none. `again`: read again while
 * nothing is shown yet; once it is, what was typed stays.
 */
export function AppInputs({ appId, appName, again = 0 }: { appId: string; appName: string; again?: number }) {
  const t = useTranslations('marketStore');
  const [status, setStatus] = useState<{ inputs: InputView[]; help?: InputHelpContext } | null>(null);
  const [values, setValues] = useState<InputValues>({});
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const problemText = useInputProblemText();

  const show = useCallback((inputs: InputView[]) => {
    setValues(Object.fromEntries(inputs.map((input) => [input.name, input.secret ? '' : (input.set ? input.value ?? '' : '')])));
  }, []);

  // What the box has now: fields not typed in follow it.
  const has = useRef<InputView[]>([]);
  const keep = useCallback((inputs: InputView[]) => {
    const plain = (input: InputView | undefined) => input?.set ? input.value ?? '' : '';
    const before = new Map(has.current.map((input) => [input.name, plain(input)]));
    has.current = inputs;
    setStatus((current) => current && { ...current, inputs });
    setValues((typed) => Object.fromEntries(inputs.map((input) => [input.name,
      !input.secret && (typed[input.name] ?? '').trim() === before.get(input.name) ? plain(input) : typed[input.name] ?? ''])));
  }, []);

  const there = useRef(false);
  const [unread, setUnread] = useState(false);
  const reads = useReads();
  const [lost, { error, unsure }] = useLostAnswer<InputView[]>();
  const load = useCallback((anew = false) => {
    if (there.current && !anew) return;
    const read = reads.begin();
    authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/inputs`)
      .then(async (response) => {
        if (!there.current) setUnread(notYet(response));
        if (!response.ok) return;
        const payload = await response.json() as { inputs: InputView[]; help?: InputHelpContext };
        if (!payload.inputs?.length || !read.counts()) return;
        if (there.current) {
          keep(payload.inputs);
          lost.seen(payload.inputs);
          return;
        }
        there.current = true;
        has.current = payload.inputs;
        setStatus({ inputs: payload.inputs, help: payload.help });
        show(payload.inputs);
      })
      .catch(() => { if (!there.current) setUnread(true); });
  }, [appId, show, keep, reads, lost]);
  useEffect(() => load(), [load, again]);
  useWhileWaiting(unsure && !pending, () => load(true), { ...UNREAD, again });
  useWhileWaiting(unread && !status, () => load(), { ...UNREAD, again });

  if (!status) return null;
  const help = status.help ?? { url: '', fqdn: '', subdomain: '', name: appName, domain: '', siteName: '' };

  // What changed: a typed secret replaces the saved one; a plain value that differs; an emptied optional one clears.
  const changes: Record<string, string | null> = {};
  for (const input of status.inputs) {
    const typed = (values[input.name] ?? '').trim();
    if (input.secret) {
      if (typed) changes[input.name] = typed;
    } else if (typed !== (input.set ? input.value ?? '' : '')) {
      changes[input.name] = typed || null;
    }
  }
  const problem = inputProblem(Object.fromEntries(Object.entries(changes).filter((entry): entry is [string, string] => entry[1] !== null)));
  const clearsRequired = status.inputs.some((input) => input.required && changes[input.name] === null);
  const changed = Object.keys(changes).length > 0;

  const save = async (body: Record<string, string | null>) => {
    setPending(true);
    setNotice('');
    lost.begin();
    let response: Response | null = null;
    try {
      response = await authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/inputs`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inputs: body }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || response.statusText);
      reads.changed();
      has.current = payload.inputs as InputView[];
      setStatus((current) => current && { ...current, inputs: payload.inputs as InputView[] });
      show(payload.inputs as InputView[]);
      setNotice(payload.restarted ? t('inputs.savedRestarted', { app: appName }) : t('inputs.saved'));
    } catch (failure) {
      // A new secret over a saved one can't be seen in what the box answers: only what was sent with it says that it was saved.
      const seen = Object.entries(body).filter(([name, value]) => value === null || status.inputs.some((input) => input.name === name && !(input.secret && input.set)));
      lost.failed({
        error: answerLost(response) && !seen.length ? t('inputs.notKnown')
          : t('devices.saveFailed', { error: failure instanceof Error ? failure.message : String(failure) }),
        answer: response,
        made: seen.length ? (now) => seen.every(([name, value]) => now.some((input) => input.name === name
          && (value === null ? !input.set : input.set && (input.secret || input.value === value)))) : undefined,
        turned: (made) => {
          setNotice(made ? t('inputs.saved') : '');
          // (What was typed since then stays.)
          if (made) setValues((typed) => Object.fromEntries(Object.entries(typed).map(([name, value]) => [name,
            value.trim() === body[name] && status.inputs.some((input) => input.name === name && input.secret) ? '' : value])));
        },
      });
      load(true);
    } finally {
      setPending(false);
    }
  };

  return (
    <AppSection id="inputs" title={t('inputs.settingsTitle')} description={t('inputs.settingsHint', { app: appName })}>
      <form className={`${groupClass} space-y-4 px-4 py-4`} onSubmit={(event) => { event.preventDefault(); if (changed && !problem && !clearsRequired) void save(changes); }}>
        <InputFields inputs={status.inputs} values={values} help={help} idPrefix={`app-input-${appId}`} saved disabled={pending}
          onChange={(name, value) => { setValues((current) => ({ ...current, [name]: value })); setNotice(''); }} />
        {status.inputs.filter((input) => input.secret && input.set && !input.required).map((input) => (
          <Button key={input.name} type="button" variant="ghost" size="sm" className="h-auto px-0 text-muted-foreground" disabled={pending}
            onClick={() => void save({ [input.name]: null })}>
            {t('inputs.remove', { label: input.label })}
          </Button>
        ))}
        {problem && <p role="alert" className="text-[13px] text-destructive">{problemText(problem, status.inputs)}</p>}
        {clearsRequired && <p role="alert" className="text-[13px] text-destructive">{t('inputs.requiredEmpty')}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={pending || !changed || Boolean(problem) || clearsRequired}>
            {pending ? <><Loader2 className="size-4 animate-spin" aria-hidden />{t('devices.saving')}</> : t('inputs.save')}
          </Button>
          {changed && !pending && <p className="text-[13px] text-muted-foreground">{t('inputs.restartNote', { app: appName })}</p>}
        </div>
        <div aria-live="polite">
          {notice && <p className="text-[13px] text-foreground">{notice}</p>}
          {error && <p role="alert" className="text-[13px] text-destructive">{error}</p>}
        </div>
      </form>
    </AppSection>
  );
}

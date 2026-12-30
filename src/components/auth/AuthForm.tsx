'use client';

/**
 * Accessible account form for login, registration and password recovery.
 *
 * Posts JSON to the local `/api/auth/*` route handlers and renders whichever
 * dictionary message the server returns through `error.messageKey` /
 * `messageKey`. No credential is ever logged or persisted client-side; on
 * success the browser is sent to the localized home page.
 *
 * Layout uses CSS logical properties only so the Persian form mirrors in RTL.
 */
import { useState, type FormEvent } from 'react';

import type { LocaleCode } from '../../server/i18n/locale.ts';
import {
  getAuthStrings,
  type AuthMessageKey,
  type AuthStrings,
} from '../../server/domain/auth/strings.ts';

export type AuthFormMode = 'login' | 'register' | 'recovery';

export interface AuthFormProps {
  readonly mode: AuthFormMode;
  readonly locale: LocaleCode;
  readonly strings: AuthStrings;
}

const FIELD_STYLE = {
  display: 'flex',
  flexDirection: 'column',
  gap: '0.25rem',
  marginBlockEnd: '0.75rem',
} as const;

const INPUT_STYLE = {
  paddingBlock: '0.4rem',
  paddingInline: '0.5rem',
  border: '1px solid #a1a1aa',
  borderRadius: '0.375rem',
} as const;

function endpointFor(mode: AuthFormMode): string {
  return mode === 'recovery' ? '/api/auth/recovery' : `/api/auth/${mode}`;
}

export function AuthForm({ mode, locale, strings }: AuthFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [preferredLanguage, setPreferredLanguage] = useState<LocaleCode>(locale);
  const [submitting, setSubmitting] = useState(false);
  const [errorKey, setErrorKey] = useState<AuthMessageKey | null>(null);
  const [statusKey, setStatusKey] = useState<AuthMessageKey | null>(null);

  const submitLabel =
    mode === 'login'
      ? strings['auth.login.submit']
      : mode === 'register'
        ? strings['auth.register.submit']
        : strings['auth.recovery.submit'];

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setErrorKey(null);
    setStatusKey(null);

    const payload: Record<string, string> =
      mode === 'recovery'
        ? { email }
        : mode === 'login'
          ? { email, password }
          : { email, password, displayName, preferredLanguage };

    try {
      const response = await fetch(endpointFor(mode), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
      const data = (await response.json()) as {
        ok?: boolean;
        messageKey?: string;
        error?: { messageKey?: string };
      };

      if (!response.ok || data.ok === false) {
        const key = data.error?.messageKey;
        setErrorKey(
          typeof key === 'string' && key in strings
            ? (key as AuthMessageKey)
            : 'auth.error.internal',
        );
        return;
      }

      if (mode === 'recovery') {
        setStatusKey('auth.recovery.requested');
        return;
      }

      setStatusKey(mode === 'login' ? 'auth.login.success' : 'auth.register.success');
      window.location.assign(`/${locale}`);
    } catch {
      setErrorKey('auth.error.internal');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate={false}>
      {errorKey !== null ? (
        <p role="alert" aria-live="assertive" style={{ color: '#b91c1c' }}>
          {strings[errorKey]}
        </p>
      ) : null}
      {statusKey !== null ? (
        <p role="status" aria-live="polite" style={{ color: '#166534' }}>
          {strings[statusKey]}
        </p>
      ) : null}

      <div style={FIELD_STYLE}>
        <label htmlFor="auth-email">{strings['auth.fields.email']}</label>
        <input
          id="auth-email"
          name="email"
          type="email"
          autoComplete="email"
          required
          dir="ltr"
          placeholder={strings['auth.fields.emailPlaceholder']}
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          style={INPUT_STYLE}
        />
      </div>

      {mode === 'register' ? (
        <div style={FIELD_STYLE}>
          <label htmlFor="auth-display-name">{strings['auth.fields.displayName']}</label>
          <input
            id="auth-display-name"
            name="displayName"
            type="text"
            autoComplete="name"
            required
            maxLength={100}
            placeholder={strings['auth.fields.displayNamePlaceholder']}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            style={INPUT_STYLE}
          />
        </div>
      ) : null}

      {mode !== 'recovery' ? (
        <div style={FIELD_STYLE}>
          <label htmlFor="auth-password">{strings['auth.fields.password']}</label>
          <input
            id="auth-password"
            name="password"
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
            minLength={mode === 'register' ? 8 : undefined}
            aria-describedby={mode === 'register' ? 'auth-password-hint' : undefined}
            placeholder={strings['auth.fields.passwordPlaceholder']}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            style={INPUT_STYLE}
          />
          {mode === 'register' ? (
            <span id="auth-password-hint" style={{ fontSize: '0.8rem' }}>
              {strings['auth.fields.passwordHint']}
            </span>
          ) : null}
        </div>
      ) : null}

      {mode === 'register' ? (
        <div style={FIELD_STYLE}>
          <label htmlFor="auth-language">{strings['auth.fields.language']}</label>
          <select
            id="auth-language"
            name="preferredLanguage"
            value={preferredLanguage}
            onChange={(event) => setPreferredLanguage(event.target.value as LocaleCode)}
            style={INPUT_STYLE}
          >
            <option value="en">{strings['auth.fields.languageEn']}</option>
            <option value="fa">{strings['auth.fields.languageFa']}</option>
          </select>
        </div>
      ) : null}

      <p style={{ fontSize: '0.8rem' }}>{strings['auth.fields.requiredLegend']}</p>

      <button
        type="submit"
        disabled={submitting}
        style={{
          paddingBlock: '0.5rem',
          paddingInline: '1rem',
          borderRadius: '0.375rem',
          border: '1px solid #27272a',
          cursor: submitting ? 'progress' : 'pointer',
        }}
      >
        {submitting ? strings['auth.status.submitting'] : submitLabel}
      </button>

      {mode === 'login' ? (
        <p style={{ marginBlockStart: '1rem', fontSize: '0.9rem' }}>
          <a href={`/${locale}/forgot-password`}>{strings['auth.login.forgotLink']}</a>
          <br />
          {strings['auth.login.noAccount']}{' '}
          <a href={`/${locale}/register`}>{strings['auth.login.registerLink']}</a>
        </p>
      ) : null}

      {mode === 'register' ? (
        <p style={{ marginBlockStart: '1rem', fontSize: '0.9rem' }}>
          {strings['auth.register.haveAccount']}{' '}
          <a href={`/${locale}/login`}>{strings['auth.register.loginLink']}</a>
          <br />
          <span>{strings['auth.register.termsNote']}</span>
        </p>
      ) : null}

      {mode === 'recovery' ? (
        <p style={{ marginBlockStart: '1rem', fontSize: '0.9rem' }}>
          <a href={`/${locale}/login`}>{strings['auth.recovery.backToLogin']}</a>
          <br />
          <span>{strings['auth.recovery.sentHint']}</span>
        </p>
      ) : null}
    </form>
  );
}

/** Resolves the dictionary for a locale on the client, falling back to English. */
export function resolveFormStrings(locale: unknown): AuthStrings {
  return getAuthStrings(locale);
}

export default AuthForm;

/**
 * Small UI primitives, shared by every page.
 *
 * Hand-written rather than pulled from a component library: the whole set is a button, a field,
 * a card, a pill and states — Tailwind alone is enough (brief §B), and a dependency would cost
 * more to review than it saves. Every interactive element keeps a visible focus ring and a real
 * label; nothing is a `<div role="button">`.
 */
import {
  type ButtonHTMLAttributes,
  forwardRef,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';

/* ------------------------------------------------------------------------- */
/* Button                                                                    */
/* ------------------------------------------------------------------------- */

type ButtonVariant = 'primary' | 'secondary' | 'ghost';
type ButtonSize = 'default' | 'sm';

const BUTTON_BASE =
  'inline-flex items-center justify-center gap-2 rounded-lg font-mono font-bold transition ' +
  'disabled:cursor-not-allowed disabled:opacity-55 focus-visible:outline-2 ' +
  'focus-visible:outline-offset-3 focus-visible:outline-brand';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'border border-brand bg-brand text-[#ffffff] hover:brightness-110 active:translate-y-px',
  secondary:
    'panel-solid border-[var(--token-gilt)] text-ink font-semibold hover:bg-[var(--token-gilt-soft)] active:translate-y-px',
  ghost: 'text-ink-soft hover:text-ink active:scale-[0.99]',
};

const BUTTON_SIZES: Record<ButtonVariant, Record<ButtonSize, string>> = {
  primary: {
    default: 'px-5 py-3 text-xs tracking-[0.1em] uppercase',
    sm: 'px-2.5 py-1.5 text-[11px] tracking-[0.06em] uppercase',
  },
  secondary: {
    default: 'px-5 py-3 text-xs tracking-[0.1em] uppercase',
    sm: 'px-2.5 py-1.5 text-[11px] tracking-[0.06em] uppercase',
  },
  ghost: {
    default: 'px-3 py-2 text-xs tracking-[0.1em] uppercase',
    sm: 'px-2 py-1 text-[11px] tracking-[0.06em] uppercase',
  },
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows a spinner and blocks input; the label stays visible so the action is still readable. */
  busy?: boolean;
}

export function Button({
  variant = 'primary',
  size = 'default',
  busy = false,
  className = '',
  children,
  disabled,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={rest.type ?? 'button'}
      className={`${BUTTON_BASE} ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[variant][size]} ${className}`}
      aria-busy={busy || undefined}
      disabled={disabled === true || busy}
      {...rest}
    >
      {busy ? <Spinner className={size === 'sm' ? 'size-3' : 'size-4'} /> : null}
      {children}
    </button>
  );
}

export function Spinner({
  label = 'Working',
  className = 'size-4',
}: {
  label?: string;
  className?: string;
}) {
  return (
    <span
      className={`inline-block animate-spin rounded-full border-2 border-current border-t-transparent ${className}`}
      role="img"
      aria-label={label}
    />
  );
}

/* ------------------------------------------------------------------------- */
/* Layout                                                                    */
/* ------------------------------------------------------------------------- */

export function Card({
  children,
  className = '',
  role,
  live,
}: {
  children: ReactNode;
  className?: string;
  /** For containers that are also a status region (`role="status"`). */
  role?: 'status' | 'alert' | 'region';
  /** Renders `aria-live`; only meaningful together with `role`. */
  live?: 'polite' | 'assertive';
}) {
  return (
    <section
      className={`panel-solid p-4 ${className}`}
      {...(role === undefined ? {} : { role })}
      {...(live === undefined ? {} : { 'aria-live': live })}
    >
      {children}
    </section>
  );
}

export function SectionTitle({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2 id={id} className="text-base font-bold tracking-tight text-ink">
      {children}
    </h2>
  );
}

/**
 * A dismissible-looking but non-blocking banner. `tone` drives colour only; the text always says
 * what happened, because colour alone is not an accessible signal.
 */
export function Banner({
  tone = 'info',
  title,
  children,
  action,
}: {
  tone?: 'info' | 'warning' | 'error' | 'success';
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const tones: Record<typeof tone, string> = {
    info: 'border-brand/25 bg-brand-soft text-brand-strong',
    success: 'border-brand/25 bg-brand-soft text-brand-strong',
    warning: 'border-warning/35 bg-warning-soft text-warning',
    error: 'border-danger/30 bg-danger-soft text-danger',
  };
  return (
    <div
      className={`flex flex-col gap-2 rounded-card border p-3 text-sm backdrop-blur-md sm:flex-row sm:items-center sm:justify-between ${tones[tone]}`}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      <div>
        <p className="font-semibold">{title}</p>
        {children === undefined ? null : <div className="mt-1">{children}</div>}
      </div>
      {action}
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Form fields                                                               */
/* ------------------------------------------------------------------------- */

interface FieldProps {
  id: string;
  label: string;
  /** Shown under the label, before the input: format hints, not errors. */
  hint?: string;
  /** Validation message; wired to the input with `aria-describedby` and `aria-invalid`. */
  error?: string | null;
  optional?: boolean;
  children: (props: { id: string; describedBy: string | undefined; invalid: boolean }) => ReactNode;
}

/**
 * One labelled field. The error text is always rendered in the DOM next to the input (not in a
 * toast) and referenced by `aria-describedby`, so a screen reader announces it on focus.
 */
export function Field({ id, label, hint, error, optional, children }: FieldProps) {
  const hintId = hint === undefined ? undefined : `${id}-hint`;
  const errorId = error === undefined || error === null ? undefined : `${id}-error`;
  const describedBy = [hintId, errorId].filter((value): value is string => value !== undefined);
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-semibold text-ink">
        {label}
        {optional === true ? (
          <span className="ml-1 font-normal text-ink-soft">(optional)</span>
        ) : null}
      </label>
      {hint === undefined ? null : (
        <p id={hintId} className="text-xs text-ink-soft">
          {hint}
        </p>
      )}
      {children({
        id,
        describedBy: describedBy.length === 0 ? undefined : describedBy.join(' '),
        invalid: error !== undefined && error !== null,
      })}
      {error === undefined || error === null ? null : (
        <p id={errorId} className="text-xs font-medium text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

const INPUT_CLASS =
  'w-full rounded-lg border bg-surface-muted px-3.5 py-3 text-base text-ink placeholder:text-ink-faint ' +
  'focus:border-[var(--token-gilt)] focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-1 ' +
  'focus-visible:outline-brand disabled:opacity-60';

export function TextInput({
  invalid = false,
  className = '',
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }) {
  return (
    <input
      className={`${INPUT_CLASS} ${invalid ? 'border-danger' : 'border-line'} ${className}`}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

export function SelectInput({
  invalid = false,
  className = '',
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { invalid?: boolean }) {
  return (
    <select
      className={`${INPUT_CLASS} ${invalid ? 'border-danger' : 'border-line'} ${className}`}
      aria-invalid={invalid || undefined}
      {...rest}
    >
      {children}
    </select>
  );
}

export const TextArea = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }
>(function TextArea({ invalid = false, className = '', ...rest }, ref) {
  return (
    <textarea
      ref={ref}
      className={`${INPUT_CLASS} min-h-28 resize-y ${invalid ? 'border-danger' : 'border-line'} ${className}`}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
});

/* ------------------------------------------------------------------------- */
/* Badges                                                                    */
/* ------------------------------------------------------------------------- */

export function Pill({
  children,
  tone = 'neutral',
  className = '',
}: {
  children: ReactNode;
  tone?: 'neutral' | 'brand' | 'accent' | 'danger';
  className?: string;
}) {
  const tones = {
    neutral: 'bg-surface-muted text-ink-soft border-line',
    brand: 'bg-brand-soft text-brand-strong border-brand/25',
    accent: 'bg-accent-soft text-accent border-accent/30',
    danger: 'bg-danger-soft text-danger border-danger/30',
  } as const;
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${tones[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

/* ------------------------------------------------------------------------- */
/* States                                                                    */
/* ------------------------------------------------------------------------- */

/** A loading placeholder with a shape, so the layout does not jump when data lands. */
export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded-lg bg-line/60 ${className}`} aria-hidden="true" />;
}

/** Loading state that announces itself once, for screen readers. */
export function LoadingBlock({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex flex-col gap-3" role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-5 w-2/3" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

/** Empty state: says what is missing and, when useful, what to do next. */
export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-card border border-dashed border-line bg-surface-muted/45 p-5">
      <p className="font-bold text-ink">{title}</p>
      {children === undefined ? null : <div className="text-sm text-ink-soft">{children}</div>}
      {action}
    </div>
  );
}

/**
 * Declared run settings (issue #220, SPEC §4 "Run settings").
 *
 * A flow declares its settings under `settings:` and uses one with a whole
 * value `${settings.name}`. This module checks the declarations, picks each
 * value by source, converts and checks it, and puts it in place of the
 * references in the parsed document. The loader calls it before every other
 * check, so a setting's value goes through the same rules as a written one.
 *
 * Replacement works on the parsed document, never on the file's text: a value
 * with quotes, newlines or YAML syntax stays one string.
 *
 * Setting values are stored in the state DB and printed by `run status`, so
 * they are not for secrets.
 */
import { isSensitiveKey } from '../persistence/db';
import type {
  ResolvedSetting, SettingDeclaration, SettingSource, SettingType, SettingValue,
} from '../types/kernel';

export interface SettingError { code: string; message: string }

/** Where this load takes setting values from. */
export interface SettingsInput {
  /**
   * `run`: resolve every setting; a required one with no value is an error.
   * `declared`: saved values and defaults only, for a command that starts
   * nothing (`explain`, `build`, `run usage`, `watch`). A required setting has
   * no value and is not an error.
   */
  mode?: 'run' | 'declared';
  /** `--set name=value`, as text. */
  set?: ReadonlyMap<string, string>;
  /** The environment the `env:` names are read from. Defaults to process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The engine manifest's values for this flow, already typed. */
  manifest?: Readonly<Record<string, unknown>>;
  /**
   * Values saved with the run. Given even when empty for a run that has
   * started: a saved value wins over every other source, and `set` may only
   * repeat it.
   */
  saved?: readonly ResolvedSetting[];
}

type Declarations = Map<string, SettingDeclaration>;

export interface SettingsResult {
  declarations: SettingDeclaration[];
  /** In declaration order. A setting with an error, or without a value in `declared` mode, is absent. */
  resolved: ResolvedSetting[];
  errors: SettingError[];
}

/** The keys one declaration may have, for the loader's key check. */
export const SETTING_KEYS = { type: true, default: true, env: true, enum: true, min: true, max: true } as const;

const NAME_RE = /^[a-z][a-z0-9_]*$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TYPES: readonly SettingType[] = ['string', 'integer', 'number', 'boolean'];
const WHOLE_REFERENCE = /^\$\{settings\.([^{}]*)\}$/;
const REFERENCE_START = '${settings.';

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** JSON, so a string shows its quotes and newlines; JSON has no text for Infinity or undefined. */
const show = (value: unknown): string => typeof value === 'number' ? String(value) : JSON.stringify(value) ?? String(value);

/** The first `=` splits, so a value may contain more. Null when there is no name. */
export function parseSetFlag(text: string): { name: string; value: string } | null {
  const at = text.indexOf('=');
  return at > 0 ? { name: text.slice(0, at), value: text.slice(at + 1) } : null;
}

export const typeText = (type: SettingType): string => (type === 'integer' ? 'an integer' : `a ${type}`);

/** Why `value` does not fit the declaration, or null when it does. */
export function settingValueProblem(decl: SettingDeclaration, value: unknown): string | null {
  const typed =
    decl.type === 'integer' ? Number.isSafeInteger(value)
    : decl.type === 'number' ? Number.isFinite(value)
    : typeof value === decl.type;
  if (!typed) return `${show(value)} is not ${typeText(decl.type)}`;
  // An environment variable cannot hold one, and every setting is passed to deterministic stations.
  if (typeof value === 'string' && value.includes('\0')) return `${show(value)} contains a NUL character`;
  if (decl.enum !== undefined && !decl.enum.includes(value as string)) {
    return `${show(value)} is not one of: ${decl.enum.join(', ')}`;
  }
  if (decl.min !== undefined && (value as number) < decl.min) return `${show(value)} is below min ${decl.min}`;
  if (decl.max !== undefined && (value as number) > decl.max) return `${show(value)} is above max ${decl.max}`;
  return null;
}

/** Convert text strictly. Text that is not a value of the type comes back unchanged, and fails the check. */
function fromText(type: SettingType, text: string): SettingValue {
  if (type === 'boolean') return text === 'true' ? true : text === 'false' ? false : text;
  if (type === 'integer' && /^-?\d+$/.test(text)) return Number(text);
  if (type === 'number' && /^-?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return Number(text);
  return text;
}

function readDeclaration(name: string, raw: unknown, errors: SettingError[]): SettingDeclaration | null {
  const before = errors.length;
  const bad = (why: string): void => {
    errors.push({ code: 'INVALID_SETTING', message: `settings.${name} ${why}` });
  };
  if (!NAME_RE.test(name)) bad(`has an invalid name. Use lowercase letters, digits and '_', starting with a letter`);
  if (!isMapping(raw)) {
    bad('must be a mapping with a type');
    return null;
  }
  const type = raw.type as SettingType;
  if (!TYPES.includes(type)) {
    bad(`has type ${show(raw.type)}. Use one of: ${TYPES.join(', ')}`);
    return null;
  }
  const numeric = type === 'integer' || type === 'number';
  for (const limit of ['min', 'max'] as const) {
    if (raw[limit] === undefined) continue;
    if (!numeric) bad(`declares ${limit}, which only an integer or a number can have`);
    else if (!Number.isFinite(raw[limit])) bad(`has ${limit} ${show(raw[limit])}, which is not a number`);
  }
  if (numeric && (raw.min as number) > (raw.max as number)) bad(`has min ${show(raw.min)} above max ${show(raw.max)}`);
  if (raw.enum !== undefined) {
    if (type !== 'string') bad('declares enum, which only a string can have');
    else if (!Array.isArray(raw.enum) || raw.enum.length === 0 || raw.enum.some(v => typeof v !== 'string')) {
      bad('must have a non-empty list of strings as its enum. Put a value YAML reads as another type in quotes');
    }
  }
  if (raw.env !== undefined && (typeof raw.env !== 'string' || !ENV_NAME_RE.test(raw.env))) {
    bad(`has env ${show(raw.env)}, which is not an environment variable name`);
  } else if (type === 'string' && raw.env !== undefined && isSensitiveKey(raw.env)) {
    // A number or a boolean is not a credential, and MAX_TOKENS is a good name for one.
    bad(`has env ${raw.env}, which looks like the name of a credential. Setting values are stored and printed. ` +
      'Read a secret from the environment in the station, or use another variable name');
  }
  if (errors.length > before) return null;
  const decl: SettingDeclaration = {
    name,
    type,
    ...(raw.default !== undefined && { default: raw.default as SettingValue }),
    ...(raw.env !== undefined && { env: raw.env as string }),
    ...(raw.enum !== undefined && { enum: raw.enum as string[] }),
    ...(raw.min !== undefined && { min: raw.min as number }),
    ...(raw.max !== undefined && { max: raw.max as number }),
  };
  const problem = decl.default === undefined ? null : settingValueProblem(decl, decl.default);
  if (problem !== null) {
    bad(`has an invalid default: ${problem}`);
    return null;
  }
  return decl;
}

const SOURCE_TEXT: Record<SettingSource, (decl: SettingDeclaration) => string> = {
  set: () => '--set',
  env: decl => `environment variable ${decl.env}`,
  manifest: () => 'the engine manifest',
  default: () => 'the default',
};

/** Describe a missing required setting's possible sources. */
function howToSet(decl: SettingDeclaration): string {
  return `Pass --set ${decl.name}=<value>${decl.env === undefined ? '' : `, set the environment variable ${decl.env}`} ` +
    'or give it a value in the engine manifest';
}

/** Check the declarations and pick a value for each. Reports every problem. */
export function resolveSettings(rawSettings: unknown, input: SettingsInput = {}): SettingsResult {
  const errors: SettingError[] = [];
  const declarations: Declarations = new Map();
  // A setting whose declaration is broken is known, so a reference or a value
  // for it does not add a second, misleading "unknown setting" error.
  const known = new Set<string>();
  if (rawSettings !== undefined && !isMapping(rawSettings)) {
    errors.push({ code: 'INVALID_SETTING', message: 'settings must be a mapping of names to declarations.' });
  } else {
    for (const [name, raw] of Object.entries(rawSettings ?? {})) {
      known.add(name);
      const decl = readDeclaration(name, raw, errors);
      if (decl !== null) declarations.set(name, decl);
    }
  }

  const resolved: ResolvedSetting[] = [];
  const names = [...known];
  const declared = input.mode === 'declared';
  const env = input.env ?? process.env;
  const manifest = new Map(Object.entries(input.manifest ?? {}));
  const saved = new Map((input.saved ?? []).map(s => [s.name, s]));
  if (!declared) {
    for (const [given, source] of [[input.set?.keys(), '--set'], [manifest.keys(), 'the engine manifest']] as const) {
      for (const name of given ?? []) {
        if (!known.has(name)) errors.push(unknownSetting(name, `${source} names it`, names));
      }
    }
  }

  for (const decl of declarations.values()) {
    const kept = saved.get(decl.name);
    const flag = input.set?.get(decl.name);
    if (input.saved !== undefined && flag !== undefined && kept?.value !== fromText(decl.type, flag)) {
      errors.push({
        code: 'INVALID_SETTING_VALUE',
        message: `setting '${decl.name}': --set gives ${show(flag)}, but the run already exists with ` +
          `${kept === undefined ? 'no saved value' : show(kept.value)}. A run keeps the values it started with`,
      });
    }
    if (kept !== undefined) {
      const problem = settingValueProblem(decl, kept.value);
      if (problem === null) {
        resolved.push({ ...kept });
      } else {
        errors.push({
          code: 'INVALID_SETTING_VALUE',
          message: `setting '${decl.name}': the value saved with the run no longer fits the flow file: ${problem}. ` +
            'Restore the declaration or start a new run',
        });
      }
      continue;
    }
    const picked = declared ? fromDefault(decl) : pick(decl, input.set, env, manifest);
    if (picked === null) {
      if (!declared) {
        errors.push({ code: 'MISSING_SETTING', message: `setting '${decl.name}' has no value and no default. ${howToSet(decl)}` });
      }
      continue;
    }
    let problem = settingValueProblem(decl, picked.value);
    if (problem === null) {
      resolved.push({ name: decl.name, ...picked });
    } else {
      if (picked.source === 'env' && isSensitiveKey(decl.env!)) problem = `[hidden]${problem.slice(show(picked.value).length)}`;
      errors.push({
        code: 'INVALID_SETTING_VALUE',
        message: `setting '${decl.name}': ${SOURCE_TEXT[picked.source](decl)} gives ${problem}`,
      });
    }
  }
  return { declarations: [...declarations.values()], resolved, errors };
}

function fromDefault(decl: SettingDeclaration): { value: SettingValue; source: SettingSource } | null {
  return decl.default === undefined ? null : { value: decl.default, source: 'default' };
}

function pick(
  decl: SettingDeclaration,
  set: SettingsInput['set'],
  env: NonNullable<SettingsInput['env']>,
  manifest: ReadonlyMap<string, unknown>,
): { value: SettingValue; source: SettingSource } | null {
  const flag = set?.get(decl.name);
  if (flag !== undefined) return { value: fromText(decl.type, flag), source: 'set' };
  const variable = decl.env === undefined ? undefined : env[decl.env];
  // An empty variable counts as not set.
  if (variable !== undefined && variable !== '') return { value: fromText(decl.type, variable), source: 'env' };
  // The value is checked by the caller, as every other one is.
  if (manifest.has(decl.name)) return { value: manifest.get(decl.name) as SettingValue, source: 'manifest' };
  return fromDefault(decl);
}

export function unknownSetting(name: string, where: string, names: readonly string[]): SettingError {
  const list = names.length === 0 ? 'the flow declares no settings' : `declared settings: ${names.join(', ')}`;
  return { code: 'UNKNOWN_SETTING', message: `setting '${name}' is not declared (${where}; ${list})` };
}

/** What a field takes, for the fields where a reference may stand. */
function allowedField(path: readonly (string | number)[]): 'text' | 'number' | 'any' | null {
  if (path[0] === 'budgets') return path.length > 1 ? 'number' : null;
  if (path[0] !== 'stations' || typeof path[1] !== 'number') return null;
  const field = path.slice(2).join('.');
  if (field === 'worker.model' || field === 'check.critic.model') return 'text';
  if (['worker.timeout_seconds', 'worker.idle_timeout_seconds', 'check.rework_cap', 'check.critic.timeout_seconds'].includes(field)) {
    return 'number';
  }
  return /^(worker|check\.critic)\.params\../.test(field) ? 'any' : null;
}

function describePath(root: Record<string, unknown>, path: readonly (string | number)[]): string {
  const stations = root.stations;
  const station = path[0] === 'stations' && typeof path[1] === 'number' && Array.isArray(stations) ? stations[path[1]] : undefined;
  const named = isMapping(station) && typeof station.id === 'string';
  const text = (named ? path.slice(2) : path)
    .reduce<string>((out, part) => typeof part === 'number' ? `${out}[${part}]` : out === '' ? part : `${out}.${part}`, '');
  return named ? `station '${station.id as string}' ${text}` : text;
}

/** Stands in for a timeout with no value, so the idle-timeout rule does not compare against the engine's default. */
const UNRESOLVED_TIMEOUT_SECONDS = Number.MAX_SAFE_INTEGER;

/**
 * Return a copy of the parsed document with each `${settings.name}` replaced
 * by its typed value. The input is not changed: a YAML alias can put one
 * object at two paths, and only one of them may allow a reference. A
 * replaced value is not read again, so a value that looks like a reference
 * stays text.
 *
 * A reference whose setting has no usable value is left as text in a text
 * field and removed from a number field. That happens when the load fails
 * anyway, and in `declared` mode, which starts nothing.
 */
export function substituteSettings(
  document: Record<string, unknown>,
  settings: Pick<SettingsResult, 'declarations' | 'resolved'>,
  errors: SettingError[],
): Record<string, unknown> {
  const raw = isMapping(document.settings) ? Object.keys(document.settings) : [];
  const types = new Map(settings.declarations.map(d => [d.name, d.type]));
  const values = new Map(settings.resolved.map(s => [s.name, s.value]));
  const open = new Set<object>();
  const refuse = (path: readonly (string | number)[], why: string): void => {
    errors.push({ code: 'SETTING_NOT_ALLOWED_HERE', message: `${describePath(document, path)}: ${why}` });
  };

  const OMIT = Symbol('omit');
  function replace(text: string, path: readonly (string | number)[]): unknown {
    if (!text.includes(REFERENCE_START)) return text;
    const kind = allowedField(path);
    if (kind === null) {
      refuse(path, `a setting cannot be used here (${show(text)}). Settings are allowed in worker model, timeout_seconds, ` +
        'idle_timeout_seconds and params, in check rework_cap, in check.critic model, timeout_seconds and params, and in budgets');
      return text;
    }
    const name = WHOLE_REFERENCE.exec(text)?.[1];
    if (name === undefined) {
      refuse(path, `${show(text)} must be the whole value, as in \${settings.name}, with nothing before or after it`);
      return text;
    }
    if (!raw.includes(name)) {
      errors.push(unknownSetting(name, `used in ${describePath(document, path)}`, raw));
    }
    const type = types.get(name);
    const numeric = type === 'integer' || type === 'number';
    if (type !== undefined && ((kind === 'number' && !numeric) || (kind === 'text' && type !== 'string'))) {
      refuse(path, `setting '${name}' is ${typeText(type)}, and this field takes ${kind === 'text' ? 'a string' : 'a number'}`);
    }
    if (values.has(name)) return values.get(name);
    if (kind !== 'number') return text;
    return path.at(-1) === 'timeout_seconds' ? UNRESOLVED_TIMEOUT_SECONDS : OMIT;
  }

  function copy(value: unknown, path: readonly (string | number)[]): unknown {
    if (typeof value === 'string') return replace(value, path);
    if (value === null || typeof value !== 'object') return value;
    // YAML allows an alias to its own parent. Such a document cannot hold a finite list of paths.
    if (open.has(value)) return value;
    open.add(value);
    try {
      if (Array.isArray(value)) return value.map((item, i) => {
        const next = copy(item, [...path, i]);
        return next === OMIT ? undefined : next;
      });
      if (!isMapping(value) || Object.getPrototypeOf(value) !== Object.prototype) return value;
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (key.includes(REFERENCE_START)) refuse(path, `a setting cannot be used as a key (${show(key)})`);
        const next = copy(item, [...path, key]);
        // defineProperty keeps a key named __proto__ an ordinary key, as the YAML parser does.
        if (next !== OMIT) Object.defineProperty(out, key, { value: next, enumerable: true, configurable: true, writable: true });
      }
      return out;
    } finally {
      open.delete(value);
    }
  }

  return copy(document, []) as Record<string, unknown>;
}

/** `CONDUIT_SETTING_<NAME>` for every setting, as deterministic stations receive them. */
export function settingsEnv(settings: readonly ResolvedSetting[] | undefined): Record<string, string> {
  return Object.fromEntries((settings ?? []).map(s => [`CONDUIT_SETTING_${s.name.toUpperCase()}`, String(s.value)]));
}

/** `name = "value" (source)`, for `run status`. JSON keeps a value with newlines on one line. */
export function formatSetting(setting: ResolvedSetting): string {
  return `setting ${setting.name} = ${show(setting.value)} (${setting.source})`;
}

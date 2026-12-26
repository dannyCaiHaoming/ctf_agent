/**
 * 參數規則的最小組合子：同一份宣告同時產生給模型看的 TypeBox schema 與原始值的嚴格檢查。
 * Pi 的 schema 驗證會先做型別轉換（例如 "42" -> 42），所以嚴格檢查必須在 `prepareArguments` 對原始值做，
 * 不能只靠 schema；兩者寫在一起是為了不讓欄位、上下限各改一邊。
 */
import { StringEnum } from '@earendil-works/pi-ai';
import { Type, type TSchema } from 'typebox';
import { isPlainObject, type JsonObject } from './facts.js';

export interface Rule {
  readonly schema: TSchema;
  /** 通過回傳 `undefined`；否則回傳只含宣告欄位名與索引的固定原因，不回顯任何輸入值或未知鍵名。 */
  readonly check: (value: unknown, at: string) => string | undefined;
}
export interface Field { readonly rule: Rule; readonly optional: true }
export type Fields = Readonly<Record<string, Rule | Field>>;

export const opt = (rule: Rule): Field => ({ rule, optional: true });

const reason = (at: string, expected: string) => at ? `${at}: ${expected}` : expected;
const child = (at: string, key: string | number) => at ? `${at}.${key}` : String(key);
const scalar = (schema: TSchema, expected: string, accepts: (value: unknown) => boolean): Rule =>
  ({ schema, check: (value, at) => accepts(value) ? undefined : reason(at, expected) });
const bounded = (value: number, min: number | undefined, max: number | undefined) =>
  (min === undefined || value >= min) && (max === undefined || value <= max);
const defined = (bounds: Record<string, number | undefined>) =>
  Object.fromEntries(Object.entries(bounds).filter(([, v]) => v !== undefined));

/** 長度以 UTF-16 單位計（與既有宿主契約相同），不是 code point。 */
export const strLen = (min?: number, max?: number): Rule =>
  scalar(Type.String(defined({ minLength: min, maxLength: max })), `must be a string${min === undefined && max === undefined ? '' : ' within the length limit'}`,
    v => typeof v === 'string' && bounded(v.length, min, max));
export const str = strLen();
export const strMax = (max: number) => strLen(undefined, max);
export const strMin = (min: number) => strLen(min);
export const bool: Rule = scalar(Type.Boolean(), 'must be a boolean', v => typeof v === 'boolean');
/** 一律要求安全整數；沒有範圍時仍拒絕非整數與超出安全範圍的值。 */
export const int = (min?: number, max?: number): Rule =>
  scalar(Type.Integer(defined({ minimum: min, maximum: max })), 'must be an integer within range',
    v => typeof v === 'number' && Number.isSafeInteger(v) && bounded(v, min, max));
export const literals = <const L extends readonly string[]>(values: L): Rule =>
  scalar(StringEnum([...values]), `must be one of ${values.join('|')}`, v => typeof v === 'string' && values.includes(v));
export const literal = (value: string): Rule => scalar(Type.Literal(value), `must be ${value}`, v => v === value);
export const numberLiterals = (values: readonly number[]): Rule =>
  scalar(Type.Union(values.map(v => Type.Literal(v))), `must be one of ${values.join('|')}`, v => typeof v === 'number' && values.includes(v));
export const pattern = (regex: RegExp, expected: string): Rule =>
  scalar(Type.String({ pattern: regex.source }), expected, v => typeof v === 'string' && regex.test(v));
export const stringWith = (expected: string, accepts: (value: string) => boolean): Rule =>
  scalar(Type.String(), expected, v => typeof v === 'string' && accepts(v));
export const stringRecord: Rule = scalar(Type.Record(Type.String(), Type.String()), 'must be an object with string values',
  v => isPlainObject(v) && Object.values(v).every(item => typeof item === 'string'));

export const list = (item: Rule, bounds: { min?: number; max?: number } = {}): Rule => ({
  schema: Type.Array(item.schema, defined({ minItems: bounds.min, maxItems: bounds.max })),
  check: (value, at) => {
    if (!Array.isArray(value)) return reason(at, 'must be an array');
    if (!bounded(value.length, bounds.min, bounds.max)) return reason(at, 'has the wrong number of items');
    for (let index = 0; index < value.length; index++) {
      const failed = item.check(value[index], child(at, index));
      if (failed) return failed;
    }
    return undefined;
  }
});

const ruleOf = (field: Rule | Field): Rule => 'optional' in field ? field.rule : field;

/** 每一層物件都是封閉的：宣告以外的鍵一律拒絕，避免被靜默丟棄後模型以為已生效。`refine` 放跨欄位不變量。 */
export function obj(fields: Fields, refine?: (value: JsonObject) => string | undefined): Rule {
  const properties = Object.fromEntries(Object.entries(fields)
    .map(([key, field]) => [key, 'optional' in field ? Type.Optional(field.rule.schema) : field.schema]));
  return {
    schema: Type.Object(properties, { additionalProperties: false }),
    check: (value, at) => {
      if (!isPlainObject(value)) return reason(at, 'must be an object');
      if (Object.keys(value).some(key => !Object.hasOwn(fields, key))) return reason(at, 'unknown argument key');
      for (const [key, field] of Object.entries(fields)) {
        if (!Object.hasOwn(value, key)) {
          if (!('optional' in field)) return reason(child(at, key), 'is required');
          continue;
        }
        // 出現的鍵一律檢查：明確的 `undefined` 或 `null` 不等於省略。
        const failed = ruleOf(field).check(value[key], child(at, key));
        if (failed) return failed;
      }
      const refined = refine?.(value);
      return refined ? reason(at, refined) : undefined;
    }
  };
}

export const union = (...rules: readonly Rule[]): Rule => ({
  schema: Type.Union(rules.map(rule => rule.schema)),
  check: (value, at) => rules.some(rule => rule.check(value, at) === undefined) ? undefined : reason(at, 'matches no allowed shape')
});

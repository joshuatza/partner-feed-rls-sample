import { parse as parseCsv } from 'csv-parse/sync';

/**
 * One row of a partner feed. `candidate` is the partner's row mapped onto the field names of
 * the normalised product; it is not trusted until src/ingest.ts validates it. `error` marks a
 * row that could not even be read.
 */
export interface FeedRow {
  line: number;
  raw: string;
  candidate?: unknown;
  error?: string;
}

/** An adapter knows one partner's file format and field names, and nothing else. */
export type Adapter = (content: string) => FeedRow[];

/**
 * "12,99" or "14.50" to 1299 / 1450, in integer arithmetic.
 * Assumes a two-decimal currency, which holds for the fixture feeds (EUR, GBP, USD).
 */
export function toMinor(amount: unknown): number | undefined {
  if (typeof amount !== 'string') return undefined;
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(amount.replace(/\s/g, ''));
  if (!match) return undefined;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

const CURRENCY_BY_SYMBOL: Record<string, string> = { '€': 'EUR', '£': 'GBP', $: 'USD' };

/** Semicolon-separated CSV, prices such as "12,99 €". Line numbers count the header. */
const alphaOutdoor: Adapter = (content) => {
  const records = parseCsv(content, {
    delimiter: ';',
    columns: true,
    info: true,
    raw: true,
    skip_empty_lines: true,
    relax_column_count: true, // a short row becomes a rejected row, not a failed file
  }) as unknown as { record: Record<string, string | undefined>; raw: string; info: { lines: number } }[];
  return records.map(({ record, raw, info }) => {
    const price = (record.price ?? '').trim();
    return {
      line: info.lines,
      raw: raw.trimEnd(),
      candidate: {
        partner_sku: record.sku,
        title: record.name,
        price_minor: toMinor(price.slice(0, -1)),
        currency: CURRENCY_BY_SYMBOL[price.slice(-1)],
        url: record.link,
        image_url: record.image?.trim() ? record.image : null,
      },
    };
  });
};

/** One JSON array, prices already in cents. "Line" is the 1-based position in the array. */
const betaHome: Adapter = (content) => {
  const items: unknown = JSON.parse(content);
  if (!Array.isArray(items)) throw new Error('expected a JSON array of products');
  return items.map((item: unknown, index) => {
    const row = (item ?? {}) as Record<string, unknown>;
    return {
      line: index + 1,
      raw: JSON.stringify(item),
      candidate: {
        partner_sku: row.id,
        title: row.productName,
        price_minor: row.priceCents,
        currency: row.currencyCode,
        url: row.productUrl,
        image_url: row.imageUrl ?? null,
      },
    };
  });
};

/** One JSON object per line, price as a decimal string in a nested object. */
const gammaBooks: Adapter = (content) =>
  content
    .split('\n')
    .map((raw, index): FeedRow => ({ line: index + 1, raw }))
    .filter((row) => row.raw.trim() !== '')
    .map((row) => {
      try {
        const book = JSON.parse(row.raw) as Record<string, unknown>;
        const price = (book.price ?? {}) as Record<string, unknown>;
        return {
          ...row,
          candidate: {
            partner_sku: book.isbn,
            title: book.title,
            price_minor: toMinor(price.amount),
            currency: price.currency,
            url: book.href,
            image_url: book.cover ?? null,
          },
        };
      } catch {
        return { ...row, error: 'malformed JSON' };
      }
    });

export const adapters: Record<string, Adapter> = {
  'alpha-outdoor': alphaOutdoor,
  'beta-home': betaHome,
  'gamma-books': gammaBooks,
};

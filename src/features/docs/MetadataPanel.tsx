import type { ReactNode } from 'react';
import { ResizableMarkdownTable, ResizableMarkdownTableHeaderCell } from './ResizableMarkdownTable';
import type { Locale } from '../../i18n';

export interface DocumentUpdate {
  version: string;
  date: string;
  summary: string;
  changes: string[];
  breaking: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function normalizeDocumentUpdates(value: unknown): DocumentUpdate[] {
  const frontmatter = record(value);
  const source = Array.isArray(value) ? value : frontmatter?.entries;
  if (!Array.isArray(source)) return [];
  return source.map((entry): DocumentUpdate | null => {
    const item = record(entry);
    if (!item || typeof item.version !== 'string' || !item.version.trim() || typeof item.date !== 'string' || !item.date.trim() || typeof item.summary !== 'string' || !item.summary.trim()) return null;
    return {
      version: item.version,
      date: item.date,
      summary: item.summary,
      changes: Array.isArray(item.changes) ? item.changes.filter((change): change is string => typeof change === 'string') : [],
      breaking: item.breaking === true,
    };
  }).filter((entry): entry is DocumentUpdate => entry !== null).sort((left, right) => right.date.localeCompare(left.date));
}

type MetadataValue = string | number | boolean | Array<string | number | boolean>;

function isMetadataValue(value: unknown): value is MetadataValue {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true;
  return Array.isArray(value) && value.every((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean');
}

function displayValue(value: string | number | boolean | Array<string | number | boolean>): ReactNode {
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

function ChangeTable({ updates, tableKey, locale }: { updates: DocumentUpdate[]; tableKey: string; locale: Locale }) {
  const labels = locale === 'ja-JP' ? ['バージョン', '日付', '変更内容'] : locale === 'en-US' ? ['Version', 'Date', 'Changes'] : ['版本', '日期', '变更'];
  return <ResizableMarkdownTable className="frontmatter-updates-table" tableKey={tableKey}><thead><tr>{labels.map((label) => <ResizableMarkdownTableHeaderCell key={label}>{label}</ResizableMarkdownTableHeaderCell>)}</tr></thead><tbody>{updates.map((update) => <tr key={`${update.version}-${update.date}`}><td className="frontmatter-update-version">{update.version}{update.breaking && <span className="frontmatter-update-breaking">BREAKING</span>}</td><td>{update.date}</td><td><strong>{update.summary}</strong>{update.changes.length > 0 && <ul>{update.changes.map((change, index) => <li key={`${change}-${index}`}>{change}</li>)}</ul>}</td></tr>)}</tbody></ResizableMarkdownTable>;
}

export function MetadataPanel({ frontmatter, documentPath, locale = 'zh-CN' }: { frontmatter: unknown; documentPath: string; locale?: Locale }) {
  const values = record(frontmatter);
  if (!values) return null;
  const updates = normalizeDocumentUpdates(values.updates);
  const metadata = Object.entries(values).flatMap(([key, value]): Array<[string, MetadataValue]> => {
    if (['title', 'updates', 'hidden', 'order'].includes(key) || !isMetadataValue(value)) return [];
    return [[key, value]];
  });
  if (!updates.length && !metadata.length) return null;

  const copy = locale === 'ja-JP'
    ? { metadata: 'ドキュメント情報', count: '項目', updates: '更新履歴', older: (count: number) => `以前の ${count} 件を表示` }
    : locale === 'en-US'
      ? { metadata: 'Document details', count: 'fields', updates: 'Update history', older: (count: number) => `Show ${count} older updates` }
      : { metadata: '文档信息', count: '项', updates: '更新履历', older: (count: number) => `查看更早的 ${count} 条更新` };
  const key = `frontmatter:${documentPath}`;
  const recent = updates.slice(0, 3);
  const older = updates.slice(3);

  return <section className="document-metadata-panel">{metadata.length > 0 && <details className="document-metadata-details"><summary>{copy.metadata} · {metadata.length} {copy.count}</summary><dl>{metadata.map(([name, value]) => <div className="document-metadata-field" key={name}><dt>{name}</dt><dd>{displayValue(value)}</dd></div>)}</dl></details>}{updates.length > 0 && <section className="frontmatter-updates" aria-label={copy.updates}><h2>{copy.updates}</h2><ChangeTable updates={recent} tableKey={`${key}:recent`} locale={locale} />{older.length > 0 && <details className="frontmatter-updates-older"><summary>{copy.older(older.length)}</summary><ChangeTable updates={older} tableKey={`${key}:older`} locale={locale} /></details>}</section>}</section>;
}

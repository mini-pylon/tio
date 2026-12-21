export type MessageFormat = "structured" | "compact" | "json";

export const MESSAGE_FORMATS: readonly MessageFormat[] = [
  "structured",
  "compact",
  "json",
] as const;

export function nextMessageFormat(current: MessageFormat): MessageFormat {
  const idx = MESSAGE_FORMATS.indexOf(current);
  return MESSAGE_FORMATS[(idx + 1) % MESSAGE_FORMATS.length];
}

export function formatLabel(fmt: MessageFormat): string {
  switch (fmt) {
    case "structured":
      return "Structured";
    case "compact":
      return "Compact";
    case "json":
      return "JSON";
  }
}

export interface SourceExcerpt {
  documentPath: string;
  startLine: number;
  endLine: number;
  text: string;
  preview: string;
  section?: string;
}

export interface ReviewAnnotation {
  id: number;
  documentPath: string;
  startLine: number;
  endLine: number;
  excerpt: string;
  preview: string;
  section?: string;
  comment: string;
  createdAt: number;
}

export interface ReviewBatch {
  primaryDocument: string;
  summaryNote: string;
  annotations: ReviewAnnotation[];
}

export function formatLineLabel(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
}

export function createReviewBatch(primaryDocument: string): ReviewBatch {
  return {
    primaryDocument,
    summaryNote: "",
    annotations: [],
  };
}

export function addAnnotationToBatch(
  batch: ReviewBatch,
  excerpt: SourceExcerpt,
  comment: string,
): ReviewAnnotation {
  const nextId =
    batch.annotations.reduce((max, a) => Math.max(max, a.id), 0) + 1;
  const ann: ReviewAnnotation = {
    id: nextId,
    documentPath: excerpt.documentPath,
    startLine: Math.min(excerpt.startLine, excerpt.endLine),
    endLine: Math.max(excerpt.startLine, excerpt.endLine),
    excerpt: excerpt.text,
    preview: excerpt.preview,
    section: excerpt.section,
    comment: comment.trim(),
    createdAt: Date.now(),
  };
  batch.annotations.push(ann);
  return ann;
}

export function groupedAnnotations(
  batch: ReviewBatch,
): Array<{ documentPath: string; items: ReviewAnnotation[] }> {
  const map = new Map<string, ReviewAnnotation[]>();
  for (const ann of batch.annotations) {
    const list = map.get(ann.documentPath) ?? [];
    list.push(ann);
    map.set(ann.documentPath, list);
  }
  return Array.from(map.entries()).map(([documentPath, items]) => ({
    documentPath,
    items,
  }));
}

function truncateChars(s: string, maxChars: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

export function formatReviewBatch(
  batch: ReviewBatch,
  format: MessageFormat = "structured",
): string {
  const groups = groupedAnnotations(batch);
  const multi = groups.length > 1;
  const primary = groups[0]?.documentPath ?? batch.primaryDocument;

  if (format === "json") {
    const mapAnn = (a: ReviewAnnotation) => ({
      id: a.id,
      start_line: a.startLine,
      end_line: a.endLine,
      excerpt: a.excerpt,
      preview: a.preview,
      section: a.section ?? null,
      comment: a.comment,
    });
    if (multi) {
      return JSON.stringify(
        {
          summary_note: batch.summaryNote,
          documents: groups.map((g) => ({
            document_path: g.documentPath,
            annotations: g.items.map(mapAnn),
          })),
        },
        null,
        2,
      );
    }
    return JSON.stringify(
      {
        document_path: primary,
        summary_note: batch.summaryNote,
        annotations: batch.annotations.map(mapAnn),
      },
      null,
      2,
    );
  }

  if (format === "compact") {
    const subject = multi
      ? groups.map((g) => g.documentPath).join(", ")
      : primary;
    const lines: string[] = [];
    if (batch.summaryNote.trim()) {
      lines.push(`[${subject}] ${batch.summaryNote.trim()}`);
    } else if (multi) {
      lines.push(`Feedback on ${groups.length} files:`);
    } else {
      lines.push(`Feedback on \`${subject}\`:`);
    }

    for (const g of groups) {
      if (multi) lines.push(`\`${g.documentPath}\`:`);
      for (const ann of g.items) {
        const label = formatLineLabel(ann.startLine, ann.endLine);
        const snippet = truncateChars(ann.preview, 80);
        if (ann.comment.trim()) {
          lines.push(`- ${label} (\`${snippet}\`): ${ann.comment.trim()}`);
        } else {
          lines.push(`- ${label} (\`${snippet}\`)`);
        }
      }
    }
    return lines.join("\n");
  }

  // Structured Markdown (Banjo parity)
  const out: string[] = [];
  if (multi) {
    out.push(`Review feedback on ${groups.length} files:`);
  } else {
    out.push(`Review feedback on \`${primary}\`:`);
  }

  if (batch.summaryNote.trim()) {
    out.push("", batch.summaryNote.trim());
  }

  let number = 0;
  for (const g of groups) {
    if (multi) {
      out.push("", `## \`${g.documentPath}\``);
    }
    for (const ann of g.items) {
      number++;
      const label = formatLineLabel(ann.startLine, ann.endLine);
      const heading = ann.section
        ? `${number}. **${label}** (${ann.section})`
        : `${number}. **${label}**`;
      out.push("", heading);
      if (ann.excerpt.trim()) {
        for (const line of ann.excerpt.split(/\r?\n/)) {
          out.push(`> ${line}`);
        }
      }
      if (ann.comment.trim()) {
        out.push("", `Comment: ${ann.comment.trim()}`);
      } else {
        out.push("", "(Highlighted for attention)");
      }
    }
  }

  return out.join("\n").trimEnd();
}

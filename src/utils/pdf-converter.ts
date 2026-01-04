import { readFile, stat } from 'fs/promises';
import { createHash } from 'crypto';
import { basename } from 'path';

// pdf-parse doesn't have proper ESM exports, so we need to use dynamic import
let pdfParse: any = null;

async function getPdfParse() {
  if (!pdfParse) {
    // Dynamic import for CommonJS module
    const module = await import('pdf-parse');
    pdfParse = module.default;
  }
  return pdfParse;
}

export interface PdfMetadata {
  title?: string;
  author?: string;
  creator?: string;
  producer?: string;
  creationDate?: Date;
  modDate?: Date;
  pageCount: number;
}

export interface PdfContent {
  text: string;
  metadata: PdfMetadata;
  filename: string;
}

export interface PdfUploadResult {
  pseudoUrl: string;
  html: string;
  metadata: PdfMetadata;
  filename: string;
  summary: string;
  title: string;
  author: string | undefined;
}

const MAX_FILE_SIZE = 30 * 1024 * 1024; // 30MB limit (same as Readwise email)

/**
 * Validates that the file exists, is a PDF, and is within size limits
 */
export async function validatePdfFile(filePath: string): Promise<void> {
  // Check file exists and get stats
  const stats = await stat(filePath).catch(() => {
    throw new Error(`File not found: ${filePath}`);
  });

  if (!stats.isFile()) {
    throw new Error(`Path is not a file: ${filePath}`);
  }

  // Check file extension
  const lowerPath = filePath.toLowerCase();
  if (!lowerPath.endsWith('.pdf')) {
    throw new Error(`File is not a PDF (must have .pdf extension): ${filePath}`);
  }

  // Check file size
  if (stats.size > MAX_FILE_SIZE) {
    const sizeMB = (stats.size / (1024 * 1024)).toFixed(2);
    throw new Error(`PDF file too large: ${sizeMB}MB (max: 30MB)`);
  }

  if (stats.size === 0) {
    throw new Error(`PDF file is empty: ${filePath}`);
  }
}

/**
 * Reads and parses a PDF file, extracting text and metadata
 */
export async function readPdfFile(filePath: string): Promise<PdfContent> {
  await validatePdfFile(filePath);

  const buffer = await readFile(filePath);
  const parse = await getPdfParse();

  const data = await parse(buffer);

  const metadata: PdfMetadata = {
    title: data.info?.Title || undefined,
    author: data.info?.Author || undefined,
    creator: data.info?.Creator || undefined,
    producer: data.info?.Producer || undefined,
    creationDate: data.info?.CreationDate ? parseDate(data.info.CreationDate) : undefined,
    modDate: data.info?.ModDate ? parseDate(data.info.ModDate) : undefined,
    pageCount: data.numpages || 0,
  };

  return {
    text: data.text || '',
    metadata,
    filename: basename(filePath),
  };
}

/**
 * Generates a unique pseudo-URL for a local PDF file
 * Format: https://local.readwise-mcp.dev/pdf/{filename}-{hash}
 * Uses HTTPS scheme as Readwise API requires valid URL format
 */
export async function generatePseudoUrl(filePath: string): Promise<string> {
  const stats = await stat(filePath);

  // Create hash from file path + modification time for uniqueness
  const hashInput = `${filePath}:${stats.mtimeMs}`;
  const hash = createHash('sha256').update(hashInput).digest('hex').substring(0, 16);

  // Clean filename for the URL
  const filename = basename(filePath)
    .replace(/\.pdf$/i, '')
    .replace(/[^a-zA-Z0-9-_]/g, '-')
    .substring(0, 50);

  return `https://local.readwise-mcp.dev/pdf/${filename}-${hash}`;
}

/**
 * Converts extracted PDF text to HTML format suitable for Readwise
 */
export function convertToHtml(content: PdfContent, customTitle?: string, customAuthor?: string): string {
  const title = customTitle || content.metadata.title || content.filename.replace(/\.pdf$/i, '');
  const author = customAuthor || content.metadata.author || '';

  // Process text: preserve paragraph structure, clean up artifacts
  const processedText = processExtractedText(content.text);

  // Build HTML document
  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(title)}</title>
  ${author ? `<meta name="author" content="${escapeHtml(author)}">` : ''}
</head>
<body>
  <article>
    <header>
      <h1>${escapeHtml(title)}</h1>
      ${author ? `<p class="author">By ${escapeHtml(author)}</p>` : ''}
      <p class="metadata">
        ${content.metadata.pageCount} pages |
        Uploaded from: ${escapeHtml(content.filename)}
      </p>
    </header>
    <div class="content">
      ${processedText}
    </div>
  </article>
</body>
</html>`;

  return html;
}

/**
 * Extracts a summary from the PDF text content
 * Takes the first meaningful paragraph(s) up to ~300 characters
 */
function extractSummary(text: string, maxLength: number = 300): string {
  // First fix any spaced-out character issues
  text = fixSpacedText(text);

  // Split into paragraphs and find meaningful ones
  const paragraphs = text
    .split(/\n\s*\n/)
    .map(p => p.replace(/\s+/g, ' ').trim())
    .filter(p => {
      // Filter out very short paragraphs, page numbers, headers
      if (p.length < 50) return false;
      if (/^\d+$/.test(p)) return false; // Just a number
      if (p.length < 100 && p === p.toUpperCase()) return false; // Short all-caps (likely header)
      return true;
    });

  if (paragraphs.length === 0) {
    // Fallback: just take first chunk of text
    const cleaned = text.replace(/\s+/g, ' ').trim();
    return cleaned.length > maxLength
      ? cleaned.substring(0, maxLength - 3) + '...'
      : cleaned;
  }

  // Take first paragraph(s) up to maxLength
  let summary = '';
  for (const para of paragraphs) {
    if (summary.length + para.length + 1 <= maxLength) {
      summary += (summary ? ' ' : '') + para;
    } else {
      // Add partial paragraph if we have room
      const remaining = maxLength - summary.length - 4; // -4 for " ..."
      if (remaining > 50 && summary.length < maxLength / 2) {
        summary += (summary ? ' ' : '') + para.substring(0, remaining) + '...';
      }
      break;
    }
  }

  return summary || text.substring(0, maxLength);
}

/**
 * Main function: reads a PDF and prepares it for Readwise upload
 */
export async function preparePdfForUpload(
  filePath: string,
  options: {
    title?: string;
    author?: string;
  } = {}
): Promise<PdfUploadResult> {
  const content = await readPdfFile(filePath);
  const pseudoUrl = await generatePseudoUrl(filePath);
  const html = convertToHtml(content, options.title, options.author);

  // Determine effective title and author
  const title = options.title || content.metadata.title || content.filename.replace(/\.pdf$/i, '');
  const author = options.author || content.metadata.author;

  // Extract summary from content
  const summary = extractSummary(content.text);

  return {
    pseudoUrl,
    html,
    metadata: content.metadata,
    filename: content.filename,
    summary,
    title,
    author,
  };
}

// Helper functions

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function parseDate(pdfDate: string): Date | undefined {
  // PDF dates are in format: D:YYYYMMDDHHmmSS or similar
  try {
    if (pdfDate.startsWith('D:')) {
      const dateStr = pdfDate.substring(2);
      const year = parseInt(dateStr.substring(0, 4));
      const month = parseInt(dateStr.substring(4, 6)) - 1;
      const day = parseInt(dateStr.substring(6, 8));
      const hour = parseInt(dateStr.substring(8, 10)) || 0;
      const minute = parseInt(dateStr.substring(10, 12)) || 0;
      const second = parseInt(dateStr.substring(12, 14)) || 0;
      return new Date(year, month, day, hour, minute, second);
    }
    return new Date(pdfDate);
  } catch {
    return undefined;
  }
}

/**
 * Fixes text that has been extracted with spaces between every character
 * e.g., "h e l l o" -> "hello", "h t t p s : / /" -> "https://"
 */
function fixSpacedText(text: string): string {
  // First pass: fix spaced URLs (common pattern)
  // e.g., "h t t p s : / / w w w . e x a m p l e . c o m"
  text = text.replace(/h t t p s? : \/ \//g, match => match.replace(/ /g, ''));

  // Detect if text appears to be spaced out (single chars separated by spaces)
  // Pattern: multiple occurrences of "char space char space char"
  const spacedPattern = /^([\w] ){4,}/;

  const lines = text.split('\n');
  const fixedLines = lines.map(line => {
    const trimmed = line.trim();

    // Check if this line looks like spaced-out text
    if (spacedPattern.test(trimmed)) {
      // Remove spaces between single characters (including punctuation)
      let fixed = trimmed
        // Fix letter sequences: "w w w" -> "www"
        .replace(/(\w) (?=\w( |$|\.))/g, '$1')
        // Fix punctuation spacing: ". c o m" -> ".com", ": / /" -> "://"
        .replace(/([.:\/]) (?=[\w\/])/g, '$1')
        // Fix remaining single-char spacing
        .replace(/(\w) (?=\w)/g, '$1');

      return fixed;
    }
    return line;
  });

  return fixedLines.join('\n');
}

function processExtractedText(text: string): string {
  // First, fix any spaced-out character issues
  text = fixSpacedText(text);

  // Split into paragraphs (double newlines typically indicate paragraph breaks)
  const paragraphs = text
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(p => p.length > 0);

  // Convert each paragraph to HTML
  const htmlParagraphs = paragraphs.map(p => {
    // Clean up common PDF artifacts
    let cleaned = p
      // Normalize whitespace within paragraph
      .replace(/\s+/g, ' ')
      // Remove page numbers that appear alone
      .replace(/^\d+\s*$/gm, '')
      // Fix common hyphenation artifacts (word- continuation)
      .replace(/(\w)-\s+(\w)/g, '$1$2')
      .trim();

    if (!cleaned) return '';

    // Detect if this might be a heading (short, no period at end, possibly all caps)
    const isLikelyHeading =
      cleaned.length < 100 &&
      !cleaned.endsWith('.') &&
      !cleaned.endsWith(',') &&
      (cleaned === cleaned.toUpperCase() || /^[A-Z][^.]*$/.test(cleaned));

    if (isLikelyHeading && cleaned.length < 60) {
      return `<h2>${escapeHtml(cleaned)}</h2>`;
    }

    return `<p>${escapeHtml(cleaned)}</p>`;
  });

  return htmlParagraphs.filter(p => p.length > 0).join('\n      ');
}

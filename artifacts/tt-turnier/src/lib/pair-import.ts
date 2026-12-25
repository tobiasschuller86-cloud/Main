export type PairImportRow = {
  lineNumber: number;
  names: [string, string];
  clubs: [string, string];
  classes: [string, string];
  error?: string;
};

export type PairImportTable = {
  label: string;
  rows: PairImportRow[];
};

const MAX_PAIR_HTML_CHARS = 2_000_000;

function splitCellAtBreaks(cell: Element): string[] {
  const values = [''];
  const visit = (node: Node) => {
    if (node.nodeType === Node.ELEMENT_NODE && (node as Element).tagName === 'BR') {
      values.push('');
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      values[values.length - 1] += node.textContent ?? '';
      return;
    }
    node.childNodes.forEach(visit);
  };
  cell.childNodes.forEach(visit);
  return values.map((value) => value.trim());
}

function isHeaderRow(row: HTMLTableRowElement): boolean {
  const cells = Array.from(row.children).filter((cell) => ['TH', 'TD'].includes(cell.tagName));
  return cells.length > 0 && cells.every((cell) => cell.tagName === 'TH');
}

function candidateCells(row: HTMLTableRowElement): Element[] {
  const cells = Array.from(row.children).filter((cell) => ['TH', 'TD'].includes(cell.tagName));
  return cells.length === 4 && /^\s*\d+\s*$/.test(cells[0].textContent ?? '')
    ? cells.slice(1)
    : cells;
}

export function parsePairHtmlTables(html: string): PairImportTable[] {
  if (html.length > MAX_PAIR_HTML_CHARS) {
    throw new Error('Der HTML-Code ist zu groß. Bitte füge höchstens 2 MB ein.');
  }
  let parsed = new DOMParser().parseFromString(html, 'text/html');
  let tables = Array.from(parsed.querySelectorAll('table'));
  if (!tables.length && /<\s*(?:tr|th|td)\b/i.test(html)) {
    const rowsMarkup = /<\s*tr\b/i.test(html) ? html : `<tr>${html}</tr>`;
    parsed = new DOMParser().parseFromString(`<table><tbody>${rowsMarkup}</tbody></table>`, 'text/html');
    tables = Array.from(parsed.querySelectorAll('table'));
  }
  const candidates: PairImportTable[] = [];

  tables.forEach((table, tableIndex) => {
    const rows = Array.from(table.querySelectorAll('tr'))
      .filter((row) => row.closest('table') === table)
      .filter((row) => !isHeaderRow(row));
    const matchingRows = rows.map((row, index) => {
      const cells = candidateCells(row);
      const values = cells.map(splitCellAtBreaks);
      const matchesPattern = cells.length >= 2
        && values[0]?.length === 2
        && values[0].every(Boolean);
      return { row, index, cells, values, matchesPattern };
    });
    if (!matchingRows.some((entry) => entry.matchesPattern)) return;

    const caption = table.querySelector(':scope > caption')?.textContent?.trim();
    const heading = table.previousElementSibling?.textContent?.trim();
    const label = (caption || heading || `Tabelle ${tableIndex + 1}`).slice(0, 100);
    const parsedRows: PairImportRow[] = matchingRows
      .filter(({ cells }) => cells.length > 0 && cells.some((cell) => (cell.textContent ?? '').trim()))
      .map(({ index, values }) => {
        const names = values[0] ?? [];
        const clubs = values[1] ?? [];
        const classes = values[2] ?? [];
        let error: string | undefined;
        if (names.length !== 2 || names.some((name) => !name)) error = 'Namen fehlen oder sind nicht durch ein <br> getrennt.';
        else if (clubs.length !== 2) error = 'Es werden zwei Vereinsangaben erwartet.';
        else if (classes.length !== 2) error = 'Es werden zwei Spielklassen erwartet.';
        return {
          lineNumber: index + 1,
          names: [names[0] ?? '', names[1] ?? ''],
          clubs: [clubs[0] ?? '', clubs[1] ?? ''],
          classes: [classes[0] ?? '', classes[1] ?? ''],
          ...(error ? { error } : {}),
        };
      });
    candidates.push({ label, rows: parsedRows });
  });

  return candidates;
}

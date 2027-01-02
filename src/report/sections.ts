export interface Section {
  name: string;
  header: string;
  footer: string;
  groups: string[][];
}

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function code(text: string) {
  if (/^[\w./@:+-]+$/.test(text)) return "`" + text + "`";

  return "<code>" + escape(text).replaceAll("|", "&#124;").replaceAll("\n", "&#10;") + "</code>";
}

export function bullets(name: string, title: string, rows: string[]): Section {
  return { name, header: `**${title}**\n\n`, groups: rows.map((row) => ["- " + row]), footer: "" };
}

export function details(name: string, title: string, rows: string[], columns = ""): Section {
  return {
    name,
    header: `<details><summary>${title}</summary>\n\n${columns}`,
    groups: rows.map((row) => [row]),
    footer: "\n\n</details>",
  };
}

export function table(name: string, title: string, columns: string[], groups: string[][]): Section {
  const headings = columns.map((column) => `<th>${column}</th>`).join("");

  return {
    name,
    header: `<details><summary>${title}</summary>\n\n<table>\n<thead><tr>${headings}</tr></thead>\n<tbody>\n`,
    groups,
    footer: "\n</tbody>\n</table>\n\n</details>",
  };
}

export function cell(value: string | number, rows = 1, columns = 1, literal = false) {
  if (!rows) return "";

  const height = rows > 1 ? ` rowspan="${rows}"` : "";
  const width = columns > 1 ? ` colspan="${columns}"` : "";
  const text = escape(String(value));

  return `<td${height}${width}>` + (literal ? `<code>${text}</code>` : text) + "</td>";
}

export function codeCell(name: string, rows = 1, columns = 1) {
  return cell(name, rows, columns, true);
}

export function row(...cells: string[]) {
  return "<tr>" + cells.join("") + "</tr>";
}

function omissionNote(omitted: Map<string, number>) {
  const labels = [];

  for (const [name, count] of omitted) {
    if (!count) continue;
    const label = count === 1 ? name.replace(/s$/, "") : name;
    labels.push(`${count} ${label}`);
  }

  return "**Omitted rows** " + labels.join(", ");
}

export function fitSummary(header: string, sections: Section[], limit = 1024 ** 2) {
  const omitted = new Map<string, number>();
  let size = Buffer.byteLength(header) + 1;

  for (const section of sections) {
    let count = 0;
    size += 2 + Buffer.byteLength(section.header) + Buffer.byteLength(section.footer);

    for (const group of section.groups) {
      count += group.length;
      for (const line of group) size += Buffer.byteLength(line) + 1;
    }

    if (count) size--;
    omitted.set(section.name, count);
  }

  const parts = [header];

  if (size <= limit) {
    for (const section of sections) {
      parts.push(section.header + section.groups.flat().join("\n") + section.footer);
    }

    return parts.join("\n\n");
  }

  let remaining = limit - Buffer.byteLength(`${header}\n\n${omissionNote(omitted)}\n`);

  for (const block of sections) {
    let available = remaining - Buffer.byteLength(`\n\n${block.header}${block.footer}`);
    const rows: string[] = [];

    for (const group of block.groups) {
      const size = Buffer.byteLength(group.join("\n")) + Number(rows.length > 0);

      if (size <= available) {
        for (const line of group) rows.push(line);
        available -= size;
      }
    }

    if (rows.length) {
      parts.push(block.header + rows.join("\n") + block.footer);
      omitted.set(block.name, (omitted.get(block.name) ?? 0) - rows.length);
      remaining = available;
    }
  }

  parts.push(omissionNote(omitted));
  return parts.join("\n\n");
}

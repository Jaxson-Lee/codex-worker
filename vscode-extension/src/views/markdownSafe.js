"use strict";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => entities[c]);
}

function safeTarget(url) {
  if (/[\s\\\x00-\x1f\x7f]/.test(url)) return false;
  if (/^https?:\/\/[^/]/i.test(url)) return URL.canParse(url);
  try {
    const decoded = decodeURIComponent(url);
    if (/&amp;(?:#|[a-z]+;)/i.test(decoded)) return false;
    return !/^[\/]|[:\\\x00-\x1f\x7f]|(?:^|\/)\.\.(?:\/|$)/.test(decoded);
  } catch { return false; }
}

// Consume each token once. Generated markup never re-enters the formatter.
function inline(line) {
  return line.replace(/`([^`]+)`|\[([^\]]+)\]\(([^()]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*|\b_([^_]+)_\b/g,
    (token, code, label, url, bold, italic, emphasis) => {
      if (code) return "<code>" + code + "</code>";
      if (label) return safeTarget(url) ? '<a href="' + url + '">' + label + "</a>" : token;
      if (bold) return "<strong>" + bold + "</strong>";
      return "<em>" + (italic || emphasis) + "</em>";
    });
}

function cells(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map(s => s.trim());
}

function renderSafeMarkdown(source) {
  const lines = escapeHtml(source).split(/\r\n?|\n/);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++].trim();
    if (!line) continue;
    const fence = line.match(/^```(.*)$/);
    const heading = line.match(/^(#{1,4})\s+(.+)/);
    const list = line.match(/^([-+*]|\d+\.)\s+/);
    if (fence) {
      const body = [];
      while (i < lines.length && !/^`{3,}\s*$/.test(lines[i].trim())) body.push(lines[i++]);
      i++;
      if (fence[1].trim()) out.push('<span class="language">' + fence[1].trim() + "</span>");
      out.push("<pre><code>" + body.join("\n") + "</code></pre>");
    } else if (heading) {
      const tag = "h" + heading[1].length;
      out.push("<" + tag + ">" + inline(heading[2]) + "</" + tag + ">");
    } else if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) {
      out.push("<hr>");
    } else if (line.includes("|") && lines[i]?.includes("|") &&
      cells(lines[i]).every(c => /^:?-{3,}:?$/.test(c))) {
      const row = (s, tag) => "<tr>" + cells(s).map(c =>
        "<" + tag + ">" + inline(c) + "</" + tag + ">").join("") + "</tr>";
      out.push("<table><thead>" + row(line, "th") + "</thead><tbody>");
      i++;
      while (lines[i]?.includes("|")) out.push(row(lines[i++], "td"));
      out.push("</tbody></table>");
    } else if (list) {
      const ordered = /^\d/.test(line);
      const tag = ordered ? "ol" : "ul";
      const marker = ordered ? /^\d+\.\s+/ : /^[-+*]\s+/;
      out.push("<" + tag + ">");
      i--;
      do {
        out.push("<li>" + inline(lines[i++].trim().replace(marker, "")) + "</li>");
      } while (i < lines.length && marker.test(lines[i].trim()));
      out.push("</" + tag + ">");
    } else if (line.startsWith("&gt;")) {
      out.push("<blockquote>" + inline(line.slice(4).trim()) + "</blockquote>");
    } else {
      out.push("<p>" + inline(line) + "</p>");
    }
  }
  return out.join("\n");
}

module.exports = { escapeHtml, renderSafeMarkdown };

/** Turns JIRA's own markup, as found in CSV exports, into Markdown. person looks up a mentioned account. */
export function toMarkdown(src: string, person: (id: string) => string | undefined = () => undefined): string {
  const kept: string[] = [];
  const keep = (s: string) => `\u0000${kept.push(s) - 1}\u0000`; // hides finished pieces from later rules
  let s = src.replace(/\r\n?/g, '\n').replaceAll('\u0000', '');

  const fence = (body: string, lang = '') => {
    const ticks = '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map(m => m[0].length + 1)));
    return `\n${keep(`${ticks}${lang}\n${body.replace(/^\n|\n$/g, '')}\n${ticks}`)}\n`;
  };
  s = s.replace(/\{code(?::([^}]*))?\}([\s\S]*?)\{code\}/g, (_, o, body) => {
    const lang = (o ?? '').split('|').map((x: string) => x.replace(/^language=/, '')).find((x: string) => /^[\w+#-]+$/.test(x)) ?? '';
    return fence(body, lang);
  });
  s = s.replace(/\{noformat(?::[^}]*)?\}([\s\S]*?)\{noformat\}/g, (_, body) => fence(body));
  s = s.replace(/\{\{(.+?)\}\}/g, (_, body) => {
    const text = body.replace(/\\([\\{}[\]*_|-])/g, '$1');
    return keep(text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``);
  });
  s = s.replace(/\{color(?::[^}]*)?\}/g, '').replace(/\{panel(?::[^}]*)?\}/g, '').replace(/\{anchor:[^}]*\}/g, '');
  s = s.replace(/\{quote\}([\s\S]*?)\{quote\}/g, (_, body) => `\n${body.trim().split('\n').map((l: string) => `> ${l}`).join('\n')}\n`);

  // Links, mentions and pictures.
  const label = (t: string) => t.replace(/[[\]]/g, '\\$&');
  const url = (u: string) => keep(/[\s()<>]/.test(u) ? `<${u.replace(/[<>\s]/g, encodeURIComponent)}>` : u);
  s = s.replace(/\[~accountid:([^\]]+)\]/g, (_, id) => keep(`@${person(id) ?? 'someone'}`)).replace(/\[~([^\]]+)\]/g, (_, id) => keep(`@${id}`));
  s = s.replace(/\[([^\]\n|]+)\|((?:https?|mailto):[^\]\n|]+)(?:\|[^\]\n]*)?\]/g, (_, t, u) => t === u ? keep(`<${u}>`) : `[${label(t)}](${url(u)})`);
  s = s.replace(/\[((?:https?):[^\]\n|]+)\]/g, (_, u) => keep(`<${u}>`));
  s = s.replace(/!([^!\n|]+\.\w{2,5})(?:\|[^!\n]*)?!/g, (_, f) => keep(`*(attachment: ${f.replace(/([*_`[\]<>])/g, '\\$1')})*`));
  s = s.replace(/https?:\/\/[^\s|\])]+/g, u => keep(u));

  const inline = (t: string) => t
    .replace(/\{([*_+^~-])\}/g, '$1') // JIRA writes *{*}bold{*}* next to other text
    .replace(/(^|[^\w*\\])\*{1,2}(?=\S)([^*\n]*?[^\s*])\*{1,2}(?![\w*])/g, '$1**$2**')
    .replace(/(^|[^\w_\\])_(?=\S)([^_\n]*?[^\s_])_(?![\w_])/g, '$1*$2*')
    .replace(/(^|[\s(])-(?=[^\s-])([^-\n]*?[^\s-])-(?=$|[\s).,;:!?])/g, '$1~~$2~~')
    .replace(/(^|[\s(])\+(?=\S)([^+\n]*?\S)\+(?=$|[\s).,;:!?])/g, '$1$2')
    .replace(/\\([{}[\]|])/g, '$1');

  const out: string[] = [];
  let table = false;
  for (const line of s.split('\n')) {
    const isRow = /^\s*\|.*\|\s*$/.test(line);
    if (!isRow) table = false;
    let m: RegExpExecArray | null;
    if ((m = /^\s*h([1-6])\.\s+(.*)$/.exec(line))) out.push(`${'#'.repeat(Number(m[1]))} ${inline(m[2]!)}`, '');
    else if ((m = /^\s*bq\.\s+(.*)$/.exec(line))) out.push(`> ${inline(m[1]!)}`, '');
    else if (/^\s*-{4,}\s*$/.test(line)) out.push('', '---', '');
    else if (isRow) {
      const head = /^\s*\|\|/.test(line);
      const cells = line.trim().split(/\|\|?/).slice(1, -1).map(c => inline(c.trim()) || ' ');
      if (!table) {
        if (out.length && out.at(-1) !== '') out.push('');
        if (!head) out.push(`|${' |'.repeat(cells.length)}`, `|${' --- |'.repeat(cells.length)}`);
      }
      out.push(`| ${cells.join(' | ')} |`);
      if (!table && head) out.push(`|${' --- |'.repeat(cells.length)}`);
      table = true;
    } else if ((m = /^\s*([*#-]*[*#]|-)\s+(.*)$/.exec(line))) {
      const depth = m[1]!.length - 1;
      if (depth === 0 && out.length && out.at(-1) !== '' && !/^\s*(-|1\.) /.test(out.at(-1)!)) out.push('');
      out.push(`${'   '.repeat(depth)}${m[1]!.endsWith('#') ? '1.' : '-'} ${inline(m[2]!)}`);
    } else out.push(inline(line));
  }
  // Kept pieces can hold other kept pieces, so put them back until none are left.
  let text = out.join('\n');
  while (/\u0000\d+\u0000/.test(text)) text = text.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]!);
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

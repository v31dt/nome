// Display only the leading command. Never echo script bodies or command output.
export function commandActivity(args) {
  const raw = typeof args?.command === 'string' ? args.command.trim() : '';
  const first = raw.split(/[\r\n;<>]|&&|\|\||(?<!\\)\|/u, 1)[0].trim();
  const program = /^[a-z][\w.-]*(?=\s|$)/i.exec(first)?.[0];
  if (!program || program.length > 32) return 'shell command';
  const suffix = first.length < raw.length ? ' …' : '';
  const limit = 104;
  const preview = text => text.length + suffix.length > limit ? text.slice(0, limit - 1) + '…' : text + suffix;
  if (!/^(?:cat|find|grep|head|ls|rg|sed|tail|wc|pwd|cd|stat|nl|diff|git|npm|npx|pytest|vitest|tsc|eslint|node|python3?|apply_patch|tee|mkdir|touch|cp|mv|rm|sort|uniq|test)$/.test(program)) {
    return 'shell command';
  }
  if (/secret|token|password|passwd|api[_-]?key|authorization|bearer|credential|private[_-]?key|\.env\b|\.npmrc|:\/\/|[\x00-\x08\x0b-\x1f\x7f]|[A-Za-z0-9_+-]{40,}/i.test(first)) {
    return program + ' [arguments hidden]';
  }
  if (/^(?:node|python3?)\s+-(?:e|c|p|w)\b/.test(first)) return program + ' …';
  if (/^sed\s+-i/.test(first)) {
    const target = /\s((?:src|tests?|docs)\/[\w./-]+)$/.exec(first);
    return 'sed -i …' + (target ? ' ' + target[1] : '');
  }
  if (/^sed\s/.test(first) && !/^sed\s+-n\s+['"]?\d+(?:,\d+)?p['"]?(?:\s|$)/.test(first)) return 'sed …';
  if (/^git\s/.test(first) && !/^git\s+(?:status|diff|log|show|ls-files|grep|branch|rev-parse)\b/.test(first)) return 'git …';
  if (/^npm\s/.test(first) && !/^npm\s+(?:run|test|ci|ls|--version)\b/.test(first)) return 'npm …';
  if (/[$`]|\s-[a-zA-Z]*[ec]\s+['"]|\s--(?:eval|command)\b|\s-exec\b/.test(first)) return program + ' …';
  const line = first.replace(/\s+/g, ' ');
  if (line.length > limit && /^(?:grep|rg) /.test(line)) {
    const target = /\s((?:src|tests?|docs|openspec)(?:\/[\w./-]*)?)$/.exec(line)?.[1];
    if (target && target.length < 65) return line.slice(0, limit - target.length - 4) + '… ' + target + suffix;
  }
  return preview(line);
}

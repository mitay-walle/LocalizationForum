# Build MCP batches from a clean checkout and fetched origin/prNNNN refs.
import collections
import difflib
import json
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

repo, out = map(Path, sys.argv[1:3])
out.mkdir(parents=True, exist_ok=True)
if list(out.glob('*.json')):
    raise ValueError('Use a new output directory')


def git(*args):
    return subprocess.check_output(['git', '-C', repo, *args])


def fields(raw):
    tree = ET.fromstring(raw)
    assert tree.tag == 'LanguageData'
    return {f.tag: [(v.text or '') for v in f.findall('li')] if len(f)
            else (f.text or '').strip() for f in tree}


def batches(kind, files):
    group = []
    size = index = 0
    for path, content in files:
        row = json.dumps(dict(path=path, content=content), ensure_ascii=False)
        n = len(row.encode())
        if group and (size + n > 1250000 or len(group) >= 300):
            (out / f'{kind}-{index:03}.json').write_text('[' + ','.join(group) + ']', 'utf8')
            group, size, index = [], 0, index + 1
        group.append(row)
        size += n
    if group:
        (out / f'{kind}-{index:03}.json').write_text('[' + ','.join(group) + ']', 'utf8')
    print(kind, len(files), index + bool(group))


if git('status', '--porcelain').strip():
    raise ValueError('Use a clean checkout')
paths = sorted(git('ls-files').decode().splitlines())
xml = {p: (repo/p).read_bytes().decode('utf8') for p in paths
       if re.match(r'^[^/]+/(DefInjected|Keyed)/.*\.xml$', p)}
extras = [(p, (repo/p).read_bytes().decode('utf8')) for p in paths
          if re.match(r'^[^/]+/(Strings/.*\.txt|WordInfo/.*\.txt|LanguageInfo\.xml)$', p)]
source = dict(xml)
wip = []
report = []
for pr in sys.argv[3:]:
    assert pr.isdecimal()
    head = 'origin/pr' + pr
    base = git('merge-base', 'HEAD', head).decode().strip()
    print(pr, git('rev-parse', head).decode().strip())
    moved_edits = {}
    count = 0
    for p in git('diff', '--name-only', '--diff-filter=M', base, head).decode().splitlines():
        moved = p not in xml and pr == '1369' and p.startswith('Ideology/DefInjected/ThingDef/Buildings_Ancient_')
        if p not in xml and not moved:
            continue
        old, new = (fields(git('show', rev + ':' + p)) for rev in (base, head))
        if moved:
            candidates = {name: fields(raw) for name, raw in xml.items()
                          if name.startswith('Core/DefInjected/ThingDef/Buildings_Ancient_')}
            for key, text in new.items():
                if text == old.get(key):
                    continue
                hits = [name for name, data in candidates.items() if key in data]
                if len(hits) != 1:
                    report.append([pr, p, key, 'unmatched'])
                    continue
                name = hits[0]
                if text != candidates[name][key]:
                    if old.get(key) != candidates[name][key]:
                        report.append([pr, p, key, 'diverged'])
                    moved_edits.setdefault(name, {})[key] = text
            continue
        current = fields(xml[p])
        tree = ET.Element('LanguageData')
        for k, v in new.items():
            if old.get(k) == v or current.get(k) == v:
                continue
            if k not in current or k not in old:
                report.append([pr, p, k, 'unmatched'])
                continue
            if isinstance(v, list):
                # Align edits against their PR base. Never slide subsequent variants after insertions.
                values = ['TODO'] * len(current[k])
                for tag, a, b, c, d in difflib.SequenceMatcher(None, old[k], v, autojunk=False).get_opcodes():
                    if tag == 'equal':
                        continue
                    if b-a != d-c:
                        report.append([pr, p, k, a, b, c, d, v[c+min(b-a,d-c):d]])
                    for i, val in zip(range(a, b), v[c:d]):
                        if i < len(values) and current[k][i] == old[k][i]:
                            values[i] = val
                        elif i >= len(values) or current[k][i] != val:
                            report.append([pr, p, k, i, 'conflict'])
                if all(t == 'TODO' for t in values):
                    continue
                el = ET.SubElement(tree, k)
                for t in values:
                    ET.SubElement(el, 'li').text = t
                    count += t != 'TODO'
            else:
                ET.SubElement(tree, k).text = v
                count += 1
                if current[k] != old[k]:
                    report.append([pr, p, k, 'diverged'])
            source[p] = source[p].replace('<'+k+'>', '<!--LF-PR #'+pr+'--><'+k+'>', 1)
        if len(tree):
            wip.append((p, ET.tostring(tree, encoding='unicode', short_empty_elements=False)))
    for name, edits in moved_edits.items():
        tree = ET.Element('LanguageData')
        for k, text in edits.items():
            source[name] = source[name].replace('<'+k+'>', '<!--LF-PR #'+pr+'--><'+k+'>', 1)
            ET.SubElement(tree, k).text = text
            count += 1
        wip.append((name, ET.tostring(tree, encoding='unicode')))
    print('variants', count)
(out/'review.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), 'utf8')
batches('source', [(p, s+'<!--LF-RimWorld:ru-->') for p, s in source.items()])
batches('extras', extras)
batches('baseline', list(xml.items()))
batches('wip', wip)

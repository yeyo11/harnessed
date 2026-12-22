import YAML from 'yaml';

const src = `# top comment
version: '3'   # quoted
anchors:
  base: &base
    image: "node:22"
    env: {A: 1, B: 2}
  web:
    <<: *base
    command: |
      echo one
      echo two
    long: "a very long string that goes past eighty columns on purpose so that folding would kick in if it was on"
list:
  - one   # first
  - two

  - three
empty:
nested:
  four: 4
  # two-space file
  five: 5
`;
const o = { lineWidth: 0, flowCollectionPadding: false, indent: 2 };
function diff(a, b) {
  const A = a.split('\n');
  const B = b.split('\n');
  const sa = new Set(A);
  const sb = new Set(B);
  return { removed: A.filter((l) => !sb.has(l)), added: B.filter((l) => !sa.has(l)) };
}
{
  const r = YAML.parseDocument(src).toString(o);
  console.log(JSON.stringify(r.split('\n').filter((l, i) => l !== src.replace(/ +#/g, ' #').split('\n')[i])), JSON.stringify(src.replace(/ +#/g, ' #').split('\n').filter((l, i) => l !== r.split('\n')[i])));
  console.log('no-op identical except spacing before comments:', src.replace(/ +#/g, ' #') === r);
}
const cases = {
  'no-op': () => {},
  'change quoted scalar via setIn': (d) => d.setIn(['version'], '4'),
  'change scalar keeping style (node.value)': (d) => { d.getIn(['version'], true).value = '4'; },
  'set key inside anchored map': (d) => d.setIn(['anchors', 'web', 'port'], 80),
  'append list item': (d) => d.addIn(['list'], 'four'),
  'delete list item by index': (d) => d.deleteIn(['list', 1]),
  'set nested new key': (d) => d.setIn(['nested', 'six'], 6),
  'delete key before comment': (d) => d.deleteIn(['nested', 'four']),
  'set flow map entry': (d) => d.setIn(['anchors', 'base', 'env', 'C'], 3),
};
for (const [name, fn] of Object.entries(cases)) {
  const d = YAML.parseDocument(src);
  fn(d);
  const r = d.toString(o);
  console.log(name, '=>', JSON.stringify(diff(src, r)), d.errors.length ? 'ERRORS' : '');
}

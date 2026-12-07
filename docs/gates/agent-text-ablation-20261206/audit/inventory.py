import subprocess, os, sys, collections
root = '/Users/caihaoming/Documents/pentest-agent'
files = subprocess.run(['git','-C',root,'ls-files','-z','--cached','--others','--exclude-standard'],capture_output=True,text=True).stdout.split('\0')
def cat(f):
    if f in ('AGENTS.md','CLAUDE.md'): return 'root-instruction','auto (Codex: AGENTS.md; Claude: CLAUDE.md→@AGENTS.md)'
    if f.startswith('.claude/agents/'): return 'subagent-definition','description auto; body = subagent prompt'
    if f == 'product/AGENTS.md' or f.startswith('product/opencode/agents/'): return 'product-runtime-role','OpenCode runtime (Solver roles); Codex auto-loads product/AGENTS.md when working under product/'
    if f.startswith('product/skills/'): return 'product-runtime-skill','OpenCode runtime on demand (method_index lists them)'
    if f == 'docs/superpowers/README.md': return 'doc-index','on demand (linked from root)'
    if f.startswith('docs/superpowers/specs/'): return 'design-spec','on demand'
    if f.startswith('docs/superpowers/analysis/'): return 'analysis','on demand'
    if f.startswith('docs/gates/'): return 'evidence-archive','on demand'
    if f.startswith('docs/'): return 'workflow-doc','on demand'
    if f in ('README.md','config/README.md'): return 'human-readme','on demand'
    if f.startswith(('tests/','fixtures/')): return 'test-material','not instructions'
    return 'other','on demand'
rows=[]
for f in files:
    if not f or not f.endswith('.md') and not f.startswith('.claude/'): continue
    p=os.path.join(root,f)
    if not os.path.isfile(p): continue
    c,l=cat(f); rows.append((f,os.path.getsize(p),c,l))
out=open(sys.argv[1],'w'); out.write('path\tbytes\tcategory\tloading\n')
for r in sorted(rows): out.write('\t'.join(map(str,r))+'\n')
agg=collections.defaultdict(lambda:[0,0])
for f,b,c,l in rows: agg[c][0]+=1; agg[c][1]+=b
for c,(n,b) in sorted(agg.items(),key=lambda kv:-kv[1][1]): print(f'{c:24} {n:4} files {b:9} B')
print('TOTAL', sum(v[0] for v in agg.values()), sum(v[1] for v in agg.values()))

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { mkdir, readFile, readdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ArtifactPublisher, snapshotFile } from '../../apps/launcher/src/artifact-tools.js';
import { isAsciiWhitespace, asciiTrimRange, trimAsciiWhitespace, candidateBoundaryFacts, candidateBoundaryWarnings } from '../../apps/launcher/src/candidate-package-tools.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';


const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

describe('D deterministic phase-controlled races and failures (not runtime)',()=>{
  const source={kind:'file' as const,run:'r',challenge:'x',sessionID:'solver',execution:'native-exec',path:'work/a'};
  it.each(['same-length-in-place','rename-file','replace-parent','symlink-parent','symlink-leaf'] as const)('H5 %s rejects modified or out-of-root source with exact phase order',async(kind)=>{
    const root=temp.tempDir('d-race-');const dir=join(root,'work'); await mkdir(join(dir,'sub'),{recursive:true});
    const path=join(dir,'sub/a');await writeFile(path,Buffer.alloc(131072,65));
    // Seed a pre-existing mtime so same-length in-place writes advance mtime even on coarse-tick Linux tmpfs (no sleep).
    const past=(Date.now()-2000)/1000;await fs.utimes(path,past,past);
    const outside=join(root,'outside');await mkdir(outside);await writeFile(join(outside,'a'),'PRIVATE_SENTINEL');
    const order:string[]=[];let mutated=false;
    const io={lstat:fs.lstat,open:async(...args:Parameters<typeof fs.open>)=>{
      order.push('ancestry-validated');
      if(kind==='symlink-leaf') {await fs.rename(path,path+'.old');await fs.symlink(join(outside,'a'),path);order.push('leaf-swapped');return fs.open(...args);}
      if(kind==='replace-parent'||kind==='symlink-parent') {
        await fs.rename(join(dir,'sub'),join(dir,'sub-old'));
        if(kind==='replace-parent') {await mkdir(join(dir,'sub'));await writeFile(path,'PRIVATE_SENTINEL');}
        else await fs.symlink(outside,join(dir,'sub'));
        order.push('parent-swapped');return fs.open(...args);
      }
      const h=await fs.open(...args);const read=h.read.bind(h);
      h.read=(async(...readArgs:any[])=>{
        if(!mutated) {mutated=true;order.push('descriptor-validated');
          if(kind==='rename-file') {await writeFile(path+'.new',Buffer.alloc(131072,66));await fs.rename(path+'.new',path);}
          else {const w=await fs.open(path,'r+');await w.write(Buffer.alloc(65536,66),0,65536,65536);await w.close();}
          order.push('source-mutated-before-read');
        }
        const r=await (read as any)(...readArgs);order.push('read-chunk');return r;
      }) as typeof h.read;
      return h;
    }};
    await expect(snapshotFile(dir,['sub','a'],io as any)).rejects.toThrow();
    expect(order[0]).toBe('ancestry-validated');expect(order.length).toBeGreaterThan(1);
  });
  it('H5 quiescent atomic rename selects a whole version; hash does not stop same-uid writes',async()=>{
    const root=temp.tempDir('d-version-');await writeFile(join(root,'a'),'OLD');
    const before=await snapshotFile(root,['a']);await writeFile(join(root,'new'),'NEW');await fs.rename(join(root,'new'),join(root,'a'));
    const after=await snapshotFile(root,['a']);expect(before.toString()).toBe('OLD');expect(after.toString()).toBe('NEW');
    // Deterministic OS counterexample: host-authorized bytes are writable outside the managed tool interface.
    const publisher=new ArtifactPublisher();const p=await publisher.publish(root,source,before,null,{},()=>{});
    await writeFile(join(root,p.ref+'.bin'),'UID');
    expect((await readFile(join(root,p.ref+'.bin'))).toString()).toBe('UID');
    await expect(publisher.read('r','x',{ref:p.ref})).rejects.toThrow();
  });
  it.each(['write-failure','cancel-before-write','cancel-after-rename','deadline-after-rename','reply-lost'] as const)('H7 %s leaves no half ref or implicit source replay',async(kind)=>{
    const root=temp.tempDir('d-persist-');let live=true,commits=0;const order:string[]=[];
    const publisher=new ArtifactPublisher({...fs,
      writeFile:async(...args:any[])=>{order.push('write');if(kind==='write-failure')throw new Error('injected disk failure');return (fs.writeFile as any)(...args);},
      rename:async(...args:any[])=>{await (fs.rename as any)(...args);commits++;order.push('rename');if(kind==='cancel-after-rename'||kind==='deadline-after-rename')live=false;}
    } as any);
    if(kind==='cancel-before-write')live=false;
    const action=()=>{order.push('check-live');if(!live)throw new Error(kind);};
    if(kind==='reply-lost') {
      // The transport drops the result after publisher linearization. Source bytes are NOT re-produced.
      await publisher.publish(root,source,Buffer.from('fixed'),true,{},action);
      const visible=publisher.snapshot();expect(visible).toHaveLength(1);
      expect((await publisher.read('r','x',{ref:visible[0]!.ref})).data).toBe('Zml4ZWQ=');expect(commits).toBe(1);
    } else {
      await expect(publisher.publish(root,source,Buffer.from('fixed'),true,{},action)).rejects.toThrow();
      expect(publisher.snapshot()).toHaveLength(0);expect(await fs.readdir(root)).toEqual([]);
    }
  });
});
it('H5 external writer rendezvous between reads rejects a mixed buffer with deterministic order',async()=>{
 const root=temp.tempDir('d-barrier-');const filePath=join(root,'a');await writeFile(filePath,Buffer.alloc(131072,65));
 const past=(Date.now()-2000)/1000;await fs.utimes(filePath,past,past);
 let reached!:()=>void,release!:()=>void;const atBarrier=new Promise<void>(r=>reached=r),resume=new Promise<void>(r=>release=r);const order:string[]=[];
 const io={lstat:fs.lstat,open:async(...args:Parameters<typeof fs.open>)=>{
   const h=await fs.open(...args),read=h.read.bind(h);let reads=0;
   h.read=(async(...readArgs:any[])=>{reads++;if(reads===2){order.push('second-read-blocked');reached();await resume;order.push('second-read-released');}
     const r=await (read as any)(...readArgs);order.push('read-'+reads);return r;}) as typeof h.read;return h;
 }};
 const pending=snapshotFile(root,['a'],io as any);await atBarrier;
 const w=await fs.open(join(root,'a'),'r+');await w.write(Buffer.alloc(65536,66),0,65536,65536);await w.close();order.push('external-write-completed');release();
 await expect(pending).rejects.toThrow();expect(order).toEqual(['read-1','second-read-blocked','external-write-completed','second-read-released','read-2']);
});

// ---------------------------------------------------------------- V4 strict ASCII whitespace and package.publish (v4-delivery-and-verification)

// §2.1.2 strict ASCII whitespace and boundary facts.
describe('V4 strict ASCII whitespace',()=>{
 it('accepts only space, tab, LF and CR',()=>{
  for(let b=0;b<256;b++)expect(isAsciiWhitespace(b),String(b)).toBe([0x20,0x09,0x0a,0x0d].includes(b));
 });
 it('never trims NUL, vertical tab, form feed or UTF-8 U+00A0',()=>{
  expect(asciiTrimRange(Buffer.from([0x20,0,0x41,0,0x0a]))).toEqual([1,4]);
  expect(trimAsciiWhitespace(Buffer.from(' x '))).toEqual(Buffer.from(' x '));
  expect(trimAsciiWhitespace(Buffer.from([0x0b,0x41,0x0c]))).toEqual(Buffer.from([0x0b,0x41,0x0c]));
  expect(asciiTrimRange(Buffer.from(' \r\n\t'))).toEqual([4,4]);
 });
 it('flags interior newlines only on long candidates and keeps NUL edges out of the whitespace warning',()=>{
  const src={ref:'r',start:0,end:0,size:0,kind:'file' as const};
  const long=Buffer.from('line one of a long report\n'.repeat(4)),short=Buffer.from('a\nb');
  expect(candidateBoundaryFacts(long.subarray(0,long.length-1),src).containsNewline).toBe(true);
  expect(candidateBoundaryWarnings(candidateBoundaryFacts(long.subarray(0,long.length-1),src)).join('\n')).toContain('span multiple lines');
  expect(candidateBoundaryWarnings(candidateBoundaryFacts(short,src))).toEqual([]);
  const nul=candidateBoundaryFacts(Buffer.from([0,0x41,0]),src);expect(nul.leadingOrTrailingWhitespace).toBe(false);expect(nul).not.toHaveProperty('containsNewline');
 });
});

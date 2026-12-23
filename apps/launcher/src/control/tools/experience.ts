/**
 * 經驗庫與 recon 紀錄工具（experience.search／read、recon.note／read）的序列區內處理。
 * 放在這裡是因為它只依工具名分派；准入檢查仍在 facade，寫入登記與暫停判定在 ProcessRecorder，經 ExperienceHost 呼叫。
 */
import { NoteRefused } from '../../experience-store.js';
import { classifyEvidenceRef } from '../../workbook.js';
import type { ExperienceHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import type { Binding } from '../types.js';
import { executeReconRead, freezeHandoff } from './recon-export.js';

export function runExperienceTool(control: ExperienceHost, binding: Binding, body: Record<string, unknown>, memoryName: string): unknown {
  control.checkExperience(binding,memoryName);
  const store=control.options.experienceStore!,args=body.args??{};
  if(memoryName==='experience.search') {const result=store.search(args);control.record(binding.sessionID,'experience.returned',true,undefined,result);return result;}
  if(memoryName==='experience.read') {const result=store.read(args);control.record(binding.sessionID,'experience.returned',true,undefined,{kind:result.kind,id:result.id,version:result.version});return result;}
  if(memoryName==='recon.note'&&!control.contextSettings().workbook&&args&&typeof args==='object'&&Object.hasOwn(args,'slot'))throw new ControlDenied('workbook disabled for this run');
  if(memoryName==='recon.note'&&binding.role==='coordinator')return control.coordinatorNote(binding,body);
  const scope=control.processScope(binding,body);
  if(memoryName==='recon.note') {
    if(args&&typeof args==='object'&&Object.hasOwn(args,'challenge'))throw new ControlDenied('challenge is bound by the host; only the Coordinator names it');
    if(binding.role==='domain-solver'&&!(args&&typeof args==='object'&&typeof (args as {slot?:unknown}).slot==='string'))throw new ControlDenied('solver notes must be workbook entries with slot');
    // Candidate material comes from solving: only the Solver proposes or withdraws candidate entries (team-decision §6.1).
    if(binding.role!=='domain-solver'&&args&&typeof args==='object'&&(args as {slot?:unknown}).slot==='candidate')throw new ControlDenied('candidate entries are written by the Domain Solver only');
    let refKinds:Map<string,string>|undefined;
    try{
      const note=store.note(scope,args,ref=>control.isValidEvidenceRef(scope.run,scope.challenge,store,ref),{
        isExecEvidence:ref=>{
          refKinds??=control.challengeRefKinds(scope.run,scope.challenge);
          const kind=classifyEvidenceRef(ref,refKinds);
          return kind==='http'||kind==='job';
        }
      }) as {id:number;sequence:number;replayed?:boolean;[key:string]:unknown};
      const {replayed,...cleanNote}=note;
      if(replayed) {
        // A replayed handoff returns the already frozen snapshot result (or the note itself) without re-running the export.
        if((args as {kind?:unknown}).kind==='handoff')return {execute:()=>control.handoffExportOf(Number(cleanNote.id))??cleanNote};
        return cleanNote;
      }
      if((args as {kind?:unknown}).kind==='handoff')return {execute:()=>freezeHandoff(control,binding,cleanNote,scope)};
      const written=control.recordWorkbookEntry(binding.sessionID,store,scope.challenge,args,cleanNote as {id:number;sequence:number});
      return written?.warnings.length?{...cleanNote,warnings:written.warnings}:cleanNote;
    }
    catch(error){if(error instanceof NoteRefused)throw new ControlDenied(error.message);if((error as {code?:string}).code?.startsWith('ERR_SQLITE'))control.pauseProcess(binding,scope.call);throw error;}
  }
  return {execute:()=>executeReconRead(control,binding,store,scope,args)};
}

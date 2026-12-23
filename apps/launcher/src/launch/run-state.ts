// 主迴圈與收尾共同讀寫的可變狀態，以及依附它的記錄函式：集中一處，兩段拆開後仍是同一份。
// 記錄函式用箭頭欄位，呼叫端可以安全解構；會被重新賦值的欄位一律經由物件讀寫。
import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { classifyRootResult, type RootResult } from '../root-result.js';

export class RunState {
  readonly timeline: Array<{ t: number; event: string; detail?: unknown }> = [];
  readonly t0 = Date.now();
  status = 'completed';
  rootId = '';
  rootResult: RootResult = classifyRootResult([]);
  frozenRootResult = false;
  preStopRootError = false;
  rootContinuations = 0;
  lastContinuedAssistant = '';
  readonly sessionIds = new Set<string>();
  readonly learningInputErrors:Array<{phase:string;at:number;status:'pending';error:string}>=[];
  readonly learningSummary:{status:string;inputErrors:RunState['learningInputErrors']}={status:'pending',inputErrors:this.learningInputErrors};

  constructor(private readonly secrets: string[]) {}

  readonly mark = (event: string, detail?: unknown) => this.timeline.push({ t: Date.now() - this.t0, event, ...(detail === undefined ? {} : { detail }) });
  readonly scrub = (text: string) => this.secrets.reduce((acc, s) => (s ? acc.split(s).join('<redacted>') : acc), text);
  readonly observeRoot = (messages: Parameters<typeof classifyRootResult>[0]) => {
    this.preStopRootError ||= messages.some(m => m.info.role === 'assistant' && !!m.info.error);
    return classifyRootResult(messages);
  };
  readonly fail = (event: string, cause: unknown) => { this.status = 'failed'; this.mark(event, this.scrub(String(cause))); };
  readonly save = async (path: string, value: unknown) => {
    try { await writeFile(path, this.scrub(JSON.stringify(value, null, 2)), { flag: 'wx' }); }
    catch (cause) { this.fail('evidence_write_error', `${path}: ${String(cause)}`); }
  };
  readonly learningFailure=(phase:string,cause:unknown)=>{
    const detail={phase,at:Date.now(),status:'pending' as const,error:this.scrub(String(cause))};this.learningInputErrors.push(detail);this.mark('learning_input_error',detail);
  };
  readonly saveLearning=async(path:string,value:unknown)=>{
    try{await writeFile(path,this.scrub(JSON.stringify(value,null,2)),{flag:'wx'});}
    catch(cause){this.learningFailure('evidence:'+basename(path),cause);this.learningSummary.status='pending';}
  };
}

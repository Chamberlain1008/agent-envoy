import {parentPort,workerData} from 'node:worker_threads';
import {Tiktoken} from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
const encoder=new Tiktoken(ranks);
export const countTokens=s=>encoder.encode(s,[],[]).length;
if(Array.isArray(workerData))parentPort.postMessage(workerData.map(countTokens));

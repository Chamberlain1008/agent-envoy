import {parentPort,workerData} from 'node:worker_threads';
import {Tiktoken} from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
const encoder=new Tiktoken(ranks);
parentPort.postMessage(workerData.map(s=>encoder.encode(s,[],[]).length));

/// <reference types="vite/client" />
import type { R6Bridge } from '@r6/shared';
import type { R6TestApi } from './test/r6test';

declare global {
  interface Window {
    r6?: R6Bridge;
    __r6test?: R6TestApi;
  }
}

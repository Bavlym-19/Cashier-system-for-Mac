'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// قناة واحدة للاتصال، والفحص الفعلي للصلاحيات يتم في العملية الرئيسية (handlers.js)
contextBridge.exposeInMainWorld('api', {
  call: async (channel, ...args) => {
    const r = await ipcRenderer.invoke('rpc', String(channel), args);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  },
});

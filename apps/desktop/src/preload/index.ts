import { contextBridge, ipcRenderer } from 'electron';
import type { SpaceId } from '@family-orca/shared';
import type { FamilyOrcaBridge } from '../shared/ipc.js';

const api: FamilyOrcaBridge = {
  getBootstrapState: (memberId?: string, spaceId?: SpaceId) =>
    ipcRenderer.invoke('hub:getBootstrapState', memberId, spaceId),

  getBotWorkspace: (memberId: string, botId: string) =>
    ipcRenderer.invoke('hub:getBotWorkspace', memberId, botId),

  updateBotMemory: (memberId: string, botId: string, memoryMd: string) =>
    ipcRenderer.invoke('hub:updateBotMemory', memberId, botId, memoryMd),

  listItems: (memberId: string, botId: string, spaceId: SpaceId) =>
    ipcRenderer.invoke('hub:listItems', memberId, botId, spaceId),

  approveNeedsYou: (
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    itemId: string,
    optionId: string,
    verifiedWithPin: boolean
  ) =>
    ipcRenderer.invoke(
      'hub:approveNeedsYou',
      memberId,
      botId,
      spaceId,
      itemId,
      optionId,
      verifiedWithPin
    ),

  listMessages: (memberId: string, botId: string, spaceId: SpaceId) =>
    ipcRenderer.invoke('hub:listMessages', memberId, botId, spaceId),

  sendMessage: (memberId: string, botId: string, spaceId: SpaceId, content: string) =>
    ipcRenderer.invoke('hub:sendMessage', memberId, botId, spaceId, content),

  listMemories: (memberId: string, botId: string, spaceId: SpaceId) =>
    ipcRenderer.invoke('hub:listMemories', memberId, botId, spaceId),

  addMemory: (
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    title: string,
    content: string
  ) => ipcRenderer.invoke('hub:addMemory', memberId, botId, spaceId, title, content),
};

contextBridge.exposeInMainWorld('familyOrca', api);

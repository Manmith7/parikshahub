import { createContext, useContext } from 'react';
import type { Session } from './api.ts';

export interface AppState {
  session: Session | null;
  setSession: (s: Session | null) => void;
  examId: string;
  setExamId: (id: string) => void;
}

export const AppContext = createContext<AppState>(null as unknown as AppState);
export const useApp = () => useContext(AppContext);

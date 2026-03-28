import React, { createContext, useContext, useState, useEffect } from 'react';

export type MeetingStatus = 'pending' | 'not_started' | 'active' | 'finished';

export interface Decision {
  id: string;
  title: string;
  text: string;
}

export interface Takeaway {
  id: string;
  title: string;
  text: string;
}

export interface ActionItem {
  id: string;
  task: string;
  status: string;
  assignee: string;
  dueDate: string;
}

export interface VoteResult {
  id: string;
  title: string;
  options: { id: string, text: string, votes: number }[];
  totalVotes: number;
  winner: string;
}

export interface Meeting {
  id: string;
  title: string;
  startTime: string;
  status: MeetingStatus;
  isHost: boolean;
  participants: number;
  participantNames: string[];
  summary: string;
  decisions: Decision[];
  takeaways: Takeaway[];
  actionItems: ActionItem[];
  votes: VoteResult[];
}

export interface KnowledgeBaseEntry {
  id: string;
  meetingId: string;
  title: string;
  date: string;
  summary: boolean;
  audio: boolean;
  chat: boolean;
}

interface MeetingContextType {
  meetings: Meeting[];
  addMeeting: (meeting: Meeting) => Promise<void>;
  endMeeting: (id: string, actionItems?: ActionItem[], votes?: VoteResult[], summaryData?: { summary?: string, decisions?: Decision[], takeaways?: Takeaway[], actionItems?: ActionItem[] }) => Promise<void>;
  knowledgeBaseEntries: KnowledgeBaseEntry[];
  addKnowledgeBaseEntry: (entry: KnowledgeBaseEntry) => void;
}

const MeetingContext = createContext<MeetingContextType | undefined>(undefined);

export function MeetingProvider({ children }: { children: React.ReactNode }) {
  const [meetings, setMeetings] = useState<Meeting[]>([]);

  useEffect(() => {
    fetch('/api/meetings')
      .then(res => res.json())
      .then(data => {
        if (Array.isArray(data)) setMeetings(data);
      })
      .catch(err => console.error('[MeetingContext] 加载会议失败:', err));
  }, []);
  const [knowledgeBaseEntries, setKnowledgeBaseEntries] = useState<KnowledgeBaseEntry[]>([]);

  const addMeeting = async (meeting: Meeting) => {
    try {
      await fetch('/api/meetings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meeting)
      });
    } catch (err) {
      console.error('[addMeeting] 写入后端失败:', err);
    }
    setMeetings(prev => [meeting, ...prev]);
  };

  const endMeeting = async (id: string, actionItems?: ActionItem[], votes?: VoteResult[], summaryData?: { summary?: string, decisions?: Decision[], takeaways?: Takeaway[], actionItems?: ActionItem[] }) => {
    const updatedFields = {
      status: 'finished',
      actionItems: summaryData?.actionItems || actionItems,
      votes: votes,
      summary: summaryData?.summary,
      decisions: summaryData?.decisions,
      takeaways: summaryData?.takeaways,
    };
    try {
      await fetch(`/api/meetings/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updatedFields)
      });
    } catch (err) {
      console.error('[endMeeting] 更新后端失败:', err);
    }
    setMeetings(prev => prev.map(m => m.id === id ? {
      ...m,
      status: 'finished',
      actionItems: summaryData?.actionItems || actionItems || m.actionItems,
      votes: votes || m.votes,
      summary: summaryData?.summary || m.summary,
      decisions: summaryData?.decisions || m.decisions,
      takeaways: summaryData?.takeaways || m.takeaways
    } : m));
  };

  const addKnowledgeBaseEntry = (entry: KnowledgeBaseEntry) => {
    setKnowledgeBaseEntries(prev => [entry, ...prev]);
  };

  return (
    <MeetingContext.Provider value={{ meetings, addMeeting, endMeeting, knowledgeBaseEntries, addKnowledgeBaseEntry }}>
      {children}
    </MeetingContext.Provider>
  );
}

export function useMeetings() {
  const context = useContext(MeetingContext);
  if (!context) throw new Error('useMeetings must be used within MeetingProvider');
  return context;
}

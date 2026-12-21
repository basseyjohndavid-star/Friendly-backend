export type ConversationPurpose =
  | 'just-talk'
  | 'make-friends'
  | 'deep-conversation'
  | 'entertainment'
  | 'need-someone-to-listen'
  | 'nigerian-lounge';

export type InterestTag =
  | 'music'
  | 'sports'
  | 'technology'
  | 'school'
  | 'culture'
  | 'books'
  | 'work'
  | 'everyday';

export interface User {
  id: string;
  username: string;
  createdAt: Date;
  isVerified: boolean;
  ageGroup: '13-17' | '18+' | 'under-13';
}

export interface Message {
  id: string;
  conversationId: string;
  senderId: string;
  text: string;
  createdAt: Date;
  clientIdempotencyKey: string;
}

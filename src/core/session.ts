export type MessageRole = "user" | "assistant";

export interface ChatMessage {
  role: MessageRole;
  content: string;
}

export class Session {
  private messages: ChatMessage[] = [];

  addMessage(role: MessageRole, content: string): ChatMessage {
    const message: ChatMessage = { role, content };
    this.messages.push(message);
    return message;
  }

  addUserMessage(content: string): ChatMessage {
    return this.addMessage("user", content);
  }

  addAssistantMessage(content: string): ChatMessage {
    return this.addMessage("assistant", content);
  }

  getHistory(): ChatMessage[] {
    return [...this.messages];
  }

  clear(): void {
    this.messages = [];
  }

  get size(): number {
    return this.messages.length;
  }
}

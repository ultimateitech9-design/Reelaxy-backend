import {
  WebSocketGateway,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { MessagesService } from './messages.service';
import { PLAN_CALLS_USED, VideoCallsService } from './video-calls.service';
import { UsersService } from '../users/users.service';
import { MatchesService } from '../matches/matches.service';
import { VideoCall } from './video-call.entity';
import { WebPushService } from '../push-notifications/web-push.service';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { DirectCallsService, UPGRADE_REQUIRED } from '../direct-calls/direct-calls.service';
import { IpBlockService } from '../security/ip-block.service';
import { ipFromHeaders } from '../common/client-ip';

/** Allow a page reload to rejoin the same audio/video call. */
const OFFLINE_END_DELAY_MS = 60_000;

/** How long an unanswered call rings before it ends as missed. */
const RING_SECONDS = 45;

@WebSocketGateway({
  cors: {
    origin: '*',
  },
  maxHttpBufferSize: 12 * 1024 * 1024,
  pingInterval: 10000,
  pingTimeout: 5000,
})
export class MessagesGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  private readonly visitorChanged = (ownerId: string) => {
    this.server?.to('user:' + ownerId).emit('profileVisitorsChanged');
  };
  private readonly callPreferenceChanged = async (userId: string, allow: boolean) => {
    if (!allow) {
      const calls = await this.videoCallsService.ringingCallsFor(userId);
      for (const call of calls) await this.endCallBySystem(call.id, 'calls_disabled');
    }
    this.emitToUser(userId, 'callPreferenceChanged', { allowDirectCalls: allow });
  };
  onModuleInit() {
    this.usersService.profileVisitorEvents.on('changed', this.visitorChanged);
    this.directCalls.callPreferenceEvents?.on('changed', this.callPreferenceChanged);
    void this.usersService.resetAllPresence();
  }
  onModuleDestroy() {
    this.usersService.profileVisitorEvents.off('changed', this.visitorChanged);
    this.directCalls.callPreferenceEvents?.off('changed', this.callPreferenceChanged);
    for (const timer of this.disconnectTimers.values()) clearTimeout(timer);
  }
  @WebSocketServer()
  server: Server;

  // Map to store connected users: userId -> Set of socketIds
  private connectedUsers = new Map<string, Set<string>>();
  private ringTimers = new Map<string, ReturnType<typeof setTimeout>>();

  // Server-side timers for direct calls: free-trial cut-off or per-minute billing.
  private callTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  // Active direct calls, so they can be ended if a participant goes offline
  // (otherwise per-minute billing would keep charging).
  private activeDirectCalls = new Map<string, { callerId: string; receiverId: string }>();
  private disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly messagesService: MessagesService,
    private readonly videoCallsService: VideoCallsService,
    private readonly usersService: UsersService,
    private readonly matchesService: MatchesService,
    private readonly jwtService: JwtService,
    private readonly directCalls: DirectCallsService,
    private readonly webPush: WebPushService,
    private readonly appPush: PushNotificationsService,
    private readonly ipBlocks: IpBlockService,
  ) {}

  /**
   * Browser push so a call rings even when Reelaxy isn't open. Push payloads are
   * small (~4 KB), so a base64 photo is never sent — only an https photo URL.
   */
  private async pushCall(call: VideoCall, kind: 'call' | 'missed_call') {
    try {
      const caller = await this.videoCallsService.participant(call.callerId);
      const name = caller?.name || 'Someone';
      const icon = caller?.photo && /^https:\/\//.test(caller.photo) ? caller.photo : null;
      const video = call.callType === 'video';
      await this.webPush.sendToUser(call.receiverId, kind === 'call'
        ? { type: 'call', title: `${name} is calling`, body: `Incoming ${video ? 'video' : 'audio'} call on Reelaxy`, url: '/user/messages', tag: `call-${call.id}`, icon, callId: call.id }
        : { type: 'missed_call', title: `Missed ${video ? 'video' : 'audio'} call`, body: `${name} tried to call you`, url: '/user/calls', tag: `call-${call.id}`, icon, callId: call.id },
        kind === 'call' ? RING_SECONDS : 24 * 3600);
    } catch {
      // Alerts are best effort; the call itself must never fail because of them.
    }
    try {
      await this.pushCallToApp(call, kind);
    } catch {
      // Same: app push must never break the call.
    }
  }

  /**
   * Mobile app (FCM). A ringing call is a data-only, high-priority message so the
   * app can show its own full-screen ringing UI, like WhatsApp. "call_ended"
   * tells every device to stop ringing; a missed call also gets a normal alert.
   */
  private async pushCallToApp(call: VideoCall, kind: 'call' | 'missed_call') {
    if (!this.appPush.isConfigured()) return;
    const caller = await this.videoCallsService.participant(call.callerId);
    const name = caller?.name || 'Someone';
    const photo = caller?.photo && /^https:\/\//.test(caller.photo) ? caller.photo : null;
    const video = call.callType === 'video';
    if (kind === 'call') {
      await this.appPush.sendToUser(call.receiverId, {
        title: `${name} is calling`,
        body: `Incoming ${video ? 'video' : 'audio'} call on Reelaxy`,
        data: {
          type: 'incoming_call',
          callId: call.id,
          callerId: call.callerId,
          callerName: name,
          callerPhoto: photo,
          callType: call.callType,
          mode: call.mode,
          ringSeconds: RING_SECONDS,
          expiresAt: new Date(Date.now() + RING_SECONDS * 1000).toISOString(),
        },
      }, { dataOnly: true, ttlSeconds: RING_SECONDS });
      return;
    }
    await this.pushCallStopped(call, 'missed');
    await this.appPush.sendToUser(call.receiverId, {
      title: `Missed ${video ? 'video' : 'audio'} call`,
      body: `${name} tried to call you`,
      data: { type: 'missed_call', callId: call.id, callerId: call.callerId, callerName: name, callType: call.callType },
    }, { channelId: 'missed_calls', tag: `call-${call.id}`, ttlSeconds: 24 * 3600 });
  }

  /** Stop the ringing screen on the receiver's phones (answered, rejected or missed). */
  private async pushCallStopped(call: VideoCall, reason: 'answered' | 'rejected' | 'missed' | 'ended') {
    try {
      if (!this.appPush.isConfigured()) return;
      await this.appPush.sendToUser(call.receiverId, {
        title: 'Call ended',
        body: '',
        data: { type: 'call_ended', callId: call.id, reason },
      }, { dataOnly: true, ttlSeconds: RING_SECONDS });
    } catch {
      // Best effort.
    }
  }

  /** Short notification text for a chat message (media and system messages get a label). */
  private messagePreview(content: string): string | null {
    const text = String(content || '');
    if (text.startsWith('__call_log__:') || text.startsWith('[CONTROL:') || text.startsWith('__chat_theme__:')) return null;
    if (text.startsWith('__voice_message__:')) return '🎤 Voice message';
    if (text.startsWith('__photo_message__:')) return '📷 Photo';
    if (text.startsWith('__video_message__:')) return '🎥 Video';
    if (text.startsWith('__gift_message__:')) return '🎁 Sent you a gift';
    if (text.startsWith('__gif_message__:')) return 'GIF';
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return null;
    return clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
  }

  /** Push a new chat message to the receiver's phones/browsers when they aren't in the app. */
  private async pushMessage(message: { id: string; conversationId: string; senderId: string; receiverId: string; content: string }) {
    try {
      if (this.isUserOnline(message.receiverId)) return;
      const preview = this.messagePreview(message.content);
      if (!preview) return;
      const sender = await this.videoCallsService.participant(message.senderId);
      const name = sender?.name || 'New message';
      const photo = sender?.photo && /^https:\/\//.test(sender.photo) ? sender.photo : null;
      await Promise.all([
        this.appPush.sendToUser(message.receiverId, {
          title: name,
          body: preview,
          data: {
            type: 'message',
            conversationId: message.conversationId,
            messageId: message.id,
            senderId: message.senderId,
            senderName: name,
            senderPhoto: photo,
          },
        }, { channelId: 'messages', tag: `chat-${message.conversationId}`, ttlSeconds: 7 * 24 * 3600 }),
        this.webPush.sendToUser(message.receiverId, {
          type: 'message', title: name, body: preview, url: '/user/messages', tag: `chat-${message.conversationId}`, icon: photo,
        }, 24 * 3600),
      ]);
    } catch {
      // Best effort.
    }
  }

  private clearCallTimers(callId: string) {
    this.clearRingTimer(callId);
    for (const timer of this.callTimers.get(callId) ?? []) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    this.callTimers.delete(callId);
    this.activeDirectCalls.delete(callId);
  }

  /** Ends a call on the server's behalf (time limit, no coins, participant offline). */
  private async endCallBySystem(callId: string, reason: string) {
    this.clearCallTimers(callId);
    try {
      const call = await this.videoCallsService.findById(callId);
      if (!call || (call.status !== 'active' && call.status !== 'ringing')) return;
      const endedCall = await this.videoCallsService.finish(call.id, call.callerId, call.status === 'ringing' ? (reason === 'calls_disabled' ? 'rejected' : 'missed') : 'ended');
      if (call.status === 'ringing' && reason !== 'calls_disabled') void this.pushCall(endedCall, 'missed_call');
      else if (call.status === 'ringing') void this.pushCallStopped(endedCall, 'rejected');
      if (endedCall.mode === 'direct') {
        await this.directCalls.setEndReason(endedCall.id, reason);
        endedCall.endReason = reason;
      } else {
        const endedMessage = await this.messagesService.upsertCallLog(endedCall);
        this.emitToUser(endedCall.callerId, 'messageUpdated', endedMessage);
        this.emitToUser(endedCall.receiverId, 'messageUpdated', endedMessage);
      }
      const payload = { call: endedCall, endedBy: reason };
      this.emitToUser(endedCall.callerId, 'videoCallEnded', payload);
      this.emitToUser(endedCall.receiverId, 'videoCallEnded', payload);
    } catch {
      // The call was already ended by a participant.
    }
  }

  /**
   * Starts server-side enforcement for an answered direct call: a free trial
   * is cut after its allowance; a paid call is charged per started minute and
   * ended as soon as the caller cannot pay for the next minute.
   */
  private async startDirectCallBilling(call: VideoCall) {
    this.activeDirectCalls.set(call.id, { callerId: call.callerId, receiverId: call.receiverId });
    const settings = await this.directCalls.settings();
    const ratePerMinute = call.ratePerMinute ?? this.directCalls.rateFor(settings, call.callType);

    if (call.isFreeTrial) {
      const limitSeconds = this.directCalls.freeSecondsFor(settings, call.callType);
      this.callTimers.set(call.id, [setTimeout(() => void this.endCallBySystem(call.id, 'free_limit'), limitSeconds * 1000)]);
      return { isFreeTrial: true, limitSeconds, ratePerMinute };
    }

    const first = await this.directCalls.chargeMinute(call.id);
    if (!first.charged) {
      await this.endCallBySystem(call.id, 'coins_exhausted');
      return { isFreeTrial: false, ratePerMinute, balance: first.balance, ended: true };
    }
    const interval = setInterval(() => {
      void this.directCalls.chargeMinute(call.id).then((next) => {
        if (!next.charged) return this.endCallBySystem(call.id, 'coins_exhausted');
        this.emitToUser(call.callerId, 'callBilling', { callId: call.id, ratePerMinute, ...next });
      }).catch(() => undefined);
    }, 60_000);
    this.callTimers.set(call.id, [interval]);
    return { isFreeTrial: false, ratePerMinute, ...first };
  }

  private getUserIdForSocket(client: Socket): string | undefined {
    for (const [userId, sockets] of this.connectedUsers.entries()) {
      if (sockets.has(client.id)) return userId;
    }
    return undefined;
  }

  private emitToUser(userId: string, event: string, payload: unknown) {
    this.server.to(`user:${userId}`).emit(event, payload);
  }

  private isUserOnline(userId: string): boolean {
    return !!this.connectedUsers.get(userId)?.size;
  }

  /**
   * Rings the receiver only if they are online right now; an offline receiver
   * is never rung later (the call shows up as missed instead). Unanswered
   * calls end after RING_SECONDS.
   */
  private async ringReceiver(call: VideoCall, payload: Record<string, unknown>) {
    try {
      return await this.directCalls.whileIncomingCallsAllowed(call.receiverId, async () => {
        const current = await this.videoCallsService.findById(call.id);
        if (current?.status !== 'ringing') return false;
        const online = this.isUserOnline(call.receiverId);
        if (online) this.emitToUser(call.receiverId, 'incomingVideoCall', payload);
        else await this.videoCallsService.markReceiverOffline(call.id);
        // Push is only sent while the receiver permits incoming calls.
        void this.pushCall(call, 'call');
        this.ringTimers.set(call.id, setTimeout(() => {
          this.ringTimers.delete(call.id);
          void this.endCallBySystem(call.id, 'no_answer');
        }, RING_SECONDS * 1000));
        return online;
      });
    } catch (error) {
      await this.endCallBySystem(call.id, 'calls_disabled');
      throw error;
    }
  }

  /** The receiver came online while a call to them is still ringing: ring now. */
  private async ringPendingCalls(userId: string) {
    try {
      const calls = await this.videoCallsService.pendingRingsFor(userId, RING_SECONDS);
      for (const call of calls) {
        try {
          await this.directCalls.whileIncomingCallsAllowed(userId, async () => {
            if ((await this.videoCallsService.findById(call.id))?.status !== 'ringing') return;
            await this.videoCallsService.markRinging(call.id);
            const [caller, receiver] = await Promise.all([
              this.videoCallsService.participant(call.callerId),
              this.videoCallsService.participant(call.receiverId),
            ]);
            this.emitToUser(userId, 'incomingVideoCall', { call, callerId: call.callerId, conversationId: call.conversationId, callType: call.callType, caller, receiver, mode: call.mode });
            this.emitToUser(call.callerId, 'callRinging', { callId: call.id });
          });
        } catch { await this.endCallBySystem(call.id, 'calls_disabled'); }
      }
    } catch {
      // The client also polls /video-calls/incoming.
    }
  }

  /** Which of these users are online now (only those who show their status), for dots on profiles. */
  @SubscribeMessage('presenceOf')
  async presenceOf(@MessageBody() data: { userIds?: unknown }, @ConnectedSocket() client: Socket) {
    const viewerId = this.getUserIdForSocket(client);
    if (!viewerId || !Array.isArray(data?.userIds)) return { userIds: [] };
    const ids = [...new Set(data.userIds.filter((id): id is string => typeof id === 'string' && id.length <= 64))].slice(0, 150);
    const live = ids.filter((id) => id !== viewerId && this.isUserOnline(id));
    return { userIds: await this.usersService.visibleOnlineUserIds(live) };
  }

  /** Online people among the viewer's call partners (respects "show online status"). */
  @SubscribeMessage('callContactsOnline')
  async callContactsOnline(@ConnectedSocket() client: Socket) {
    const viewerId = this.getUserIdForSocket(client);
    if (!viewerId) return { userIds: [] };
    const partnerIds = await this.videoCallsService.recentCallPartnerIds(viewerId);
    const live = partnerIds.filter((id) => this.isUserOnline(id));
    return { userIds: await this.usersService.visibleOnlineUserIds(live) };
  }

  private clearRingTimer(callId: string) {
    const timer = this.ringTimers.get(callId);
    if (timer) clearTimeout(timer);
    this.ringTimers.delete(callId);
  }

  disconnectUser(userId: string) {
    this.server?.in(`user:${userId}`).disconnectSockets(true);
  }

  async handleConnection(client: Socket) {
    const token = (client.handshake.auth?.token || client.handshake.query.token) as string | undefined;
    let userId: string | undefined;

    try {
      if (!token) throw new Error('Missing socket token');
      if (await this.ipBlocks.isBlocked(ipFromHeaders(client.handshake.headers as any, client.handshake.address))) throw new Error('IP blocked');
      const jwtSecret = process.env.JWT_SECRET?.trim();
      if (!jwtSecret) throw new Error('JWT_SECRET must be configured in .env');
      const payload = await this.jwtService.verifyAsync(token, {
        secret: jwtSecret,
      });
      userId = payload.sub || payload.userId;
      if (!userId || !await this.usersService.isActiveAccount(userId)) throw new Error('Account is not active');
      client.data.userId = userId;
    } catch {
      client.disconnect(true);
      return;
    }

    if (userId) {
      clearTimeout(this.disconnectTimers.get(userId));
      this.disconnectTimers.delete(userId);
      const authenticatedUserId = userId;
      client.use(async (_packet, next) => {
        try {
          if (!await this.usersService.isActiveAccount(authenticatedUserId)) {
            next(new Error('Account is no longer active'));
            client.disconnect(true);
            return;
          }
          next();
        } catch { next(new Error('Unable to verify account')); client.disconnect(true); }
      });
      await client.join(`user:${userId}`);
      const userSockets = this.connectedUsers.get(userId);
      if (!userSockets || userSockets.size === 0) {
        this.connectedUsers.set(userId, new Set([client.id]));
        await this.usersService.updatePresence(userId, true);
        await this.broadcastPresenceToMatches(userId, true);
        await this.ringPendingCalls(userId);
      } else {
        userSockets.add(client.id);
      }
      client.emit('presenceReady');
    }
  }

  async handleDisconnect(client: Socket) {
    let disconnectedUserId: string | null = null;
    for (const [userId, sockets] of this.connectedUsers.entries()) {
      if (sockets.has(client.id)) {
        sockets.delete(client.id);
        if (sockets.size === 0) {
          this.connectedUsers.delete(userId);
          disconnectedUserId = userId;
        }
        break;
      }
    }

    if (disconnectedUserId) {
      const offlineUserId = disconnectedUserId;
      clearTimeout(this.disconnectTimers.get(offlineUserId));
      this.disconnectTimers.set(offlineUserId, setTimeout(() => {
        this.disconnectTimers.delete(offlineUserId);
        if (this.isUserOnline(offlineUserId)) return;
        void this.videoCallsService.busyCandidates(offlineUserId, RING_SECONDS).then(async calls => {
          for (const call of calls) {
            if (this.isUserOnline(offlineUserId)) return;
            if (call.status === 'active') await this.endCallBySystem(call.id, 'disconnected');
          }
        }).catch(() => undefined);
      }, OFFLINE_END_DELAY_MS));
      const now = new Date();
      await this.usersService.updatePresence(disconnectedUserId, false);
      await this.broadcastPresenceToMatches(disconnectedUserId, false, now);
    }
  }

  private async broadcastPresenceToMatches(userId: string, isOnline: boolean, lastSeen?: Date) {
    try {
      const activeMatches = await this.matchesService.presenceRecipients(userId);
      const payload = await this.usersService.visiblePresence(userId, isOnline, lastSeen);

      activeMatches.forEach(match => {
        const otherId = match.senderId === userId ? match.receiverId : match.senderId;
        const otherSockets = this.connectedUsers.get(otherId);
        if (otherSockets) {
          for (const socketId of otherSockets) {
            this.server.to(socketId).emit('USER_STATUS_CHANGED', payload);
          }
        }
      });
    } catch (error) {
      console.error('Error broadcasting presence', error);
    }
  }

  @SubscribeMessage('onlineFriendsSnapshot')
  async onlineFriendsSnapshot(@ConnectedSocket() client: Socket) {
    const viewerId = this.getUserIdForSocket(client);
    if (!viewerId) return { userIds: [] };
    const matches = await this.matchesService.presenceRecipients(viewerId);
    const friendIds = [...new Set(matches.map(match => match.senderId === viewerId ? match.receiverId : match.senderId))];
    if (!friendIds.length) return { userIds: [] };
    // Actual Socket.IO room membership is authoritative. Persisted isOnline
    // flags can survive a crashed server or an interrupted disconnect.
    const connected = await this.server.in(friendIds.map(id => 'user:' + id)).fetchSockets();
    const friends = new Set(friendIds);
    const liveIds = [...new Set(connected.map(socket => socket.data.userId).filter((id): id is string => typeof id === 'string' && friends.has(id)))];
    return { userIds: await this.usersService.visibleOnlineUserIds(liveIds) };
  }

  /** REST fallback and socket sends share the same immediate delivery path. */
  async deliverMessage(savedMessage: any) {
    const messageForSender = {
      ...savedMessage,
      deliveryStatus: this.isUserOnline(savedMessage.receiverId) ? 'delivered' : 'sent',
    };
    this.emitToUser(savedMessage.receiverId, 'receiveMessage', await this.messagesService.forViewer(savedMessage, savedMessage.receiverId));
    this.emitToUser(savedMessage.senderId, 'receiveMessage', messageForSender);
    void this.pushMessage(savedMessage);
    return messageForSender;
  }

  conversationsChanged(userIds: string[], conversationIds: string[]) {
    for (const id of new Set(userIds)) this.emitToUser(id, 'conversationsChanged', { conversationIds });
  }

  publishRead(conversationId: string, readerId: string, messages: any[]) {
    const payload = { conversationId, readerId, messageIds: messages.map(message => message.id) };
    for (const id of new Set([readerId, ...messages.map(message => message.senderId)])) {
      this.emitToUser(id, 'messagesRead', payload);
    }
    return payload;
  }

  @SubscribeMessage('sendMessage')
  async handleSendMessage(
    @MessageBody() data: { conversationId: string; receiverId: string; content: string; replyToMessageId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const senderId = this.getUserIdForSocket(client);
    if (!senderId) return { error: 'Not authenticated' };

    let savedMessage;
    try {
      savedMessage = await this.messagesService.create(data.conversationId, senderId, data.receiverId, data.content, data.replyToMessageId);
    } catch (error: any) {
      return { error: error?.message || 'Could not send message' };
    }

    const messageForSender = await this.deliverMessage(savedMessage);

    // Keep the existing event and acknowledge the request separately. Nest treats
    // an { event, data } return as an emit, leaving socket callbacks unanswered.
    client.emit('messageSent', messageForSender);
    return { data: messageForSender };
  }

  @SubscribeMessage('editMessage')
  async handleEditMessage(
    @MessageBody() data: { messageId: string; receiverId: string; content: string },
    @ConnectedSocket() client: Socket,
  ) {
    const userId = this.getUserIdForSocket(client);
    if (!userId) return { error: 'Not authenticated' };

    try {
      const message = await this.messagesService.update(data.messageId, userId, data.content);
      this.emitToUser(data.receiverId, 'messageUpdated', message);
      this.emitToUser(userId, 'messageUpdated', message);
      this.conversationsChanged([message.senderId, message.receiverId], [message.conversationId]);
      return { data: message };
    } catch (error: any) {
      return { error: error?.message || 'Could not edit message' };
    }
  }

  @SubscribeMessage('deleteMessage')
  async handleDeleteMessage(
    @MessageBody() data: { messageId: string; receiverId: string; scope?: 'me' | 'everyone' },
    @ConnectedSocket() client: Socket,
  ) {
    const userId = this.getUserIdForSocket(client);
    if (!userId) return { error: 'Not authenticated' };

    try {
      const scope = data.scope || 'me';
      const message = await this.messagesService.remove(data.messageId, userId, scope);
      const payload = { message, scope, userId };
      if (scope === 'everyone') this.emitToUser(message.receiverId, 'messageDeleted', payload);
      this.emitToUser(userId, 'messageDeleted', payload);
      this.conversationsChanged(scope === 'everyone' ? [userId, message.receiverId] : [userId], [message.conversationId]);
      return { data: payload };
    } catch (error: any) {
      return { error: error?.message || 'Could not delete message' };
    }
  }

  @SubscribeMessage('togglePin')
  async handleTogglePin(
    @MessageBody() data: { messageId: string; receiverId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const userId = this.getUserIdForSocket(client);
    if (!userId) return { error: 'Not authenticated' };

    try {
      const message = await this.messagesService.togglePin(data.messageId, userId);
      this.server.to(client.id).emit('messageMetaChanged', message);
      return { event: 'messageMetaChanged', data: message };
    } catch (error: any) {
      return { error: error?.message || 'Could not pin message' };
    }
  }

  @SubscribeMessage('toggleStar')
  async handleToggleStar(
    @MessageBody() data: { messageId: string; receiverId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const userId = this.getUserIdForSocket(client);
    if (!userId) return { error: 'Not authenticated' };

    try {
      const message = await this.messagesService.toggleStar(data.messageId, userId);
      this.server.to(client.id).emit('messageMetaChanged', message);
      return { event: 'messageMetaChanged', data: message };
    } catch (error: any) {
      return { error: error?.message || 'Could not star message' };
    }
  }

  @SubscribeMessage('toggleReaction')
  async handleToggleReaction(
    @MessageBody() data: { messageId: string; conversationId: string; receiverId: string; emoji: string },
    @ConnectedSocket() client: Socket,
  ) {
    const userId = this.getUserIdForSocket(client);
    if (!userId) return { error: 'Not authenticated' };

    try {
      const updatedReactions = await this.messagesService.toggleReaction(data.messageId, userId, data.emoji);
      const payload = { messageId: data.messageId, conversationId: data.conversationId, reactions: updatedReactions };

      // Emit messageReactionChanged to both receiver and sender
      this.emitToUser(data.receiverId, 'messageReactionChanged', payload);
      this.server.to(client.id).emit('messageReactionChanged', payload);

      return { event: 'reactionToggled', data: payload };
    } catch (error: any) {
      return { error: error?.message || 'Could not toggle reaction' };
    }
  }

  @SubscribeMessage('typing')
  handleTyping(
    @MessageBody() data: { conversationId?: string; receiverId: string; isTyping: boolean },
    @ConnectedSocket() client: Socket,
  ) {
    const senderId = this.getUserIdForSocket(client);
    if (!senderId) return { error: 'Not authenticated' };

    this.emitToUser(data.receiverId, 'typingStatus', {
      conversationId: data.conversationId,
      userId: senderId,
      isTyping: data.isTyping,
    });
  }

  @SubscribeMessage('recording')
  handleRecording(
    @MessageBody() data: { conversationId?: string; receiverId: string; isRecording: boolean },
    @ConnectedSocket() client: Socket,
  ) {
    const senderId = this.getUserIdForSocket(client);
    if (!senderId) return { error: 'Not authenticated' };

    this.emitToUser(data.receiverId, 'recordingStatus', {
      conversationId: data.conversationId,
      userId: senderId,
      isRecording: data.isRecording,
    });
  }

  @SubscribeMessage('markMessagesRead')
  async handleMarkMessagesRead(
    @MessageBody() data: { conversationId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const readerId = this.getUserIdForSocket(client);
    if (!readerId) return { error: 'Not authenticated' };

    try {
      const readMessages = await this.messagesService.markAsRead(data.conversationId, readerId);
      const payload = this.publishRead(data.conversationId, readerId, readMessages);
      return { data: payload };
    } catch (error: any) {
      return { error: error?.message || 'Could not mark messages as read' };
    }
  }

  @SubscribeMessage('startVideoCall')
  async handleStartVideoCall(
    @MessageBody() data: { conversationId: string; receiverId: string; callType?: 'audio' | 'video' },
    @ConnectedSocket() client: Socket,
  ) {
    const callerId = this.getUserIdForSocket(client);
    if (!callerId) return { error: 'Not authenticated' };

    const callType = data.callType === 'audio' ? 'audio' : 'video';
    const busy = await this.busyResponse(data.receiverId);
    if (busy) return busy;
    try {
      const { freeCallsEnabled } = await this.directCalls.settings();
      const call = await this.videoCallsService.start(data.conversationId, callerId, data.receiverId, callType, freeCallsEnabled);
      const callMessage = await this.messagesService.upsertCallLog(call);
      this.emitToUser(call.callerId, 'receiveMessage', callMessage);
      this.emitToUser(call.receiverId, 'receiveMessage', callMessage);
      const [caller, receiver] = await Promise.all([
        this.videoCallsService.participant(call.callerId),
        this.videoCallsService.participant(call.receiverId),
      ]);
      const payload = { call, callerId, conversationId: data.conversationId, callType, caller, receiver };
      const receiverOnline = await this.ringReceiver(call, payload);
      const callerPayload = { ...payload, receiverOnline };
      this.server.to(client.id).emit('videoCallStarted', callerPayload);
      return { event: 'videoCallStarted', data: callerPayload };
    } catch (error: any) {
      // Plan calls used up: the call goes ahead like any paid call (coins per
      // minute, or the monthly free trial calls).
      if (error?.message === PLAN_CALLS_USED) return this.startPaidCall(client, callerId, data.receiverId, callType);
      return { error: error?.message || 'Could not start call' };
    }
  }

  /** Paid call to someone the caller has not matched with (see DirectCallsService). */
  @SubscribeMessage('startDirectCall')
  async handleStartDirectCall(
    @MessageBody() data: { receiverId: string; callType?: 'audio' | 'video' },
    @ConnectedSocket() client: Socket,
  ) {
    const callerId = this.getUserIdForSocket(client);
    if (!callerId) return { error: 'Not authenticated' };

    return this.startPaidCall(client, callerId, data.receiverId, data.callType === 'audio' ? 'audio' : 'video');
  }

  /** Error returned to the caller when the other person is already on a call. */
  private async busyResponse(receiverId: string) {
    if (!receiverId || !this.isUserOnline(receiverId)) return null;
    // Only calls where both people are still connected count: a call left
    // open by a closed browser must not keep someone "busy".
    const calls = await this.videoCallsService.busyCandidates(receiverId, RING_SECONDS);
    if (!calls.some((call) => this.isUserOnline(call.callerId) && this.isUserOnline(call.receiverId))) return null;
    const receiver = await this.videoCallsService.participant(receiverId);
    return { error: `${receiver?.name ?? 'This person'} is busy on another call. Try again later.`, code: 'BUSY' };
  }

  private async startPaidCall(client: Socket, callerId: string, receiverId: string, callType: 'audio' | 'video') {
    const busy = await this.busyResponse(receiverId);
    if (busy) return busy;
    try {
      const plan = await this.directCalls.planCall(callerId, receiverId, callType);
      const call = await this.directCalls.createCall(callerId, receiverId, callType, plan);
      const [caller, receiver] = await Promise.all([
        this.videoCallsService.participant(call.callerId),
        this.videoCallsService.participant(call.receiverId),
      ]);
      const payload = { call, callerId, conversationId: null, callType, caller, receiver, mode: 'direct' as const };
      const receiverOnline = await this.ringReceiver(call, payload);
      const callerPayload = { ...payload, receiverOnline };
      this.server.to(client.id).emit('videoCallStarted', callerPayload);
      return { event: 'videoCallStarted', data: callerPayload };
    } catch (error: any) {
      const message = error?.message || 'Could not start call';
      if (message !== UPGRADE_REQUIRED) return { error: message };
      const { freeCallsEnabled } = await this.directCalls.settings().catch(() => ({ freeCallsEnabled: true }));
      return freeCallsEnabled
        ? { error: 'Your free calls for this month are used up. Buy coins to keep calling.', code: UPGRADE_REQUIRED }
        : { error: 'You don\'t have enough coins for this call. Recharge your wallet to call.', code: UPGRADE_REQUIRED, reason: 'no_coins' };
    }
  }

  /** Gift during a call: charged to the sender, receiver notified at once. */
  @SubscribeMessage('sendCallGift')
  async handleSendCallGift(
    @MessageBody() data: { callId: string; amount?: number; gift?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const senderId = this.getUserIdForSocket(client);
    if (!senderId) return { error: 'Not authenticated' };
    try {
      const gift = await this.directCalls.sendCallGift(senderId, data.callId, Number(data.amount), data.gift);
      this.emitToUser(gift.receiverId, 'callGiftReceived', { callId: data.callId, senderName: gift.senderName, coins: gift.coins, giftLabel: gift.giftLabel, giftEmoji: gift.giftEmoji });
      return { ok: true, coins: gift.coins, giftLabel: gift.giftLabel, balance: gift.balance };
    } catch (error: any) {
      const message = error?.message || 'Gift could not be sent.';
      return message === UPGRADE_REQUIRED
        ? { error: 'Not enough coins for this gift.', code: UPGRADE_REQUIRED }
        : { error: message };
    }
  }

  @SubscribeMessage('acceptVideoCall')
  async handleAcceptVideoCall(
    @MessageBody() data: { callId: string; callerId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const receiverId = this.getUserIdForSocket(client);
    if (!receiverId) return { error: 'Not authenticated' };

    try {
      const call = await this.videoCallsService.accept(data.callId, receiverId);
      this.clearRingTimer(call.id);
      void this.pushCallStopped(call, 'answered');
      if (call.mode === 'direct') {
        const billing = await this.startDirectCallBilling(call);
        const payload = { call, receiverId, maxDurationMinutes: null, mode: 'direct' as const, billing };
        // Only the caller sees balances; the receiver just needs any time limit.
        this.emitToUser(data.callerId, 'videoCallAccepted', payload);
        const receiverPayload = { ...payload, billing: { isFreeTrial: billing.isFreeTrial, limitSeconds: 'limitSeconds' in billing ? billing.limitSeconds : undefined } };
        this.server.to(client.id).emit('videoCallAccepted', receiverPayload);
        client.to(`user:${receiverId}`).emit('videoCallAnsweredElsewhere', { callId: call.id });
        return { event: 'videoCallAccepted', data: receiverPayload };
      }
      const callMessage = await this.messagesService.upsertCallLog(call);
      this.emitToUser(call.callerId, 'messageUpdated', callMessage);
      this.emitToUser(call.receiverId, 'messageUpdated', callMessage);
      const limitSeconds = this.videoCallsService.planCallSeconds(call);
      const payload = { call, receiverId, maxDurationMinutes: null, billing: limitSeconds ? { isFreeTrial: true, limitSeconds } : undefined };
      this.emitToUser(data.callerId, 'videoCallAccepted', payload);
      this.server.to(client.id).emit('videoCallAccepted', payload);
      // The receiver's other tabs/devices are still ringing: tell them to stop.
      client.to(`user:${receiverId}`).emit('videoCallAnsweredElsewhere', { callId: call.id });
      if (limitSeconds) {
        this.callTimers.set(call.id, [setTimeout(() => void this.endCallBySystem(call.id, 'free_limit'), limitSeconds * 1000)]);
      }
      return { event: 'videoCallAccepted', data: payload };
    } catch (error: any) {
      return { error: error?.message || 'Could not accept call' };
    }
  }

  /** Rejoin an active call without accepting it again or restarting billing. */
  @SubscribeMessage('resumeVideoCall')
  async handleResumeVideoCall(
    @MessageBody() data: { callId: string; mediaReady?: boolean },
    @ConnectedSocket() client: Socket,
  ) {
    const userId = this.getUserIdForSocket(client);
    if (!userId) return { error: 'Not authenticated', retryable: true };
    if (typeof data?.callId !== 'string' || !data.callId) return { error: 'Call not found.' };
    const call = await this.videoCallsService.findById(data?.callId);
    if (!call || (call.callerId !== userId && call.receiverId !== userId)) return { error: 'Call not found.' };
    if (call.status !== 'active' || !call.startedAt) return { error: 'This call has ended.' };
    const otherUserId = call.callerId === userId ? call.receiverId : call.callerId;
    const otherUser = await this.videoCallsService.participant(otherUserId);
    let limit: { endsAt: number; isFreeTrial: boolean; canTopUp: boolean; ratePerMinute?: number } | null = null;
    if (call.mode === 'direct') {
      const settings = await this.directCalls.settings();
      const ratePerMinute = call.ratePerMinute ?? this.directCalls.rateFor(settings, call.callType);
      if (call.isFreeTrial) {
        limit = { endsAt: call.startedAt.getTime() + this.directCalls.freeSecondsFor(settings, call.callType) * 1000, isFreeTrial: true, canTopUp: call.callerId === userId };
      } else if (call.callerId === userId) {
        const summary = await this.directCalls.summary(userId);
        limit = { endsAt: call.startedAt.getTime() + (call.billedMinutes + Math.floor(summary.balance / ratePerMinute)) * 60000, isFreeTrial: false, canTopUp: true, ratePerMinute };
      }
    } else {
      const seconds = this.videoCallsService.planCallSeconds(call);
      if (seconds) limit = { endsAt: call.startedAt.getTime() + seconds * 1000, isFreeTrial: true, canTopUp: call.callerId === userId };
    }
    if (limit && limit.endsAt <= Date.now()) {
      await this.endCallBySystem(call.id, limit.isFreeTrial ? 'free_limit' : 'coins_exhausted');
      return { error: 'The call time has run out.' };
    }
    if (data.mediaReady) {
      // The original caller always offers, even when the receiver refreshed.
      this.emitToUser(call.callerId, 'videoCallReconnect', { callId: call.id });
    }
    return { call, otherUser, limit };
  }

  @SubscribeMessage('endVideoCall')
  async handleEndVideoCall(
    @MessageBody() data: { callId: string; otherUserId: string; status?: 'ended' | 'rejected' | 'missed' },
    @ConnectedSocket() client: Socket,
  ) {
    const userId = this.getUserIdForSocket(client);
    if (!userId) return { error: 'Not authenticated' };

    try {
      this.clearCallTimers(data.callId);
      const before = await this.videoCallsService.findById(data.callId);
      const call = await this.videoCallsService.finish(data.callId, userId, data.status || 'ended');
      // Caller hung up before an answer: turn the ringing alert into "missed".
      if (before?.status === 'ringing' && userId === before.callerId) void this.pushCall(call, 'missed_call');
      // Receiver declined on one device: stop the ringing on their other phones.
      else if (before?.status === 'ringing' && userId === before.receiverId) void this.pushCallStopped(call, 'rejected');
      if (call.mode !== 'direct') {
        const callMessage = await this.messagesService.upsertCallLog(call);
        this.emitToUser(call.callerId, 'messageUpdated', callMessage);
        this.emitToUser(call.receiverId, 'messageUpdated', callMessage);
      }
      const payload = { call, endedBy: userId };
      this.emitToUser(data.otherUserId, 'videoCallEnded', payload);
      this.server.to(client.id).emit('videoCallEnded', payload);
      return { event: 'videoCallEnded', data: payload };
    } catch (error: any) {
      return { error: error?.message || 'Could not end call' };
    }
  }

  @SubscribeMessage('videoSignal')
  async handleVideoSignal(
    @MessageBody() data: { receiverId: string; callId: string; signalType: 'offer' | 'answer' | 'ice'; payload: unknown; negotiationId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const senderId = this.getUserIdForSocket(client);
    if (!senderId) return { error: 'Not authenticated' };
    const call = await this.videoCallsService.findById(data.callId);
    if (!call || call.status !== 'active' || ![call.callerId, call.receiverId].includes(senderId)
      || data.receiverId !== (call.callerId === senderId ? call.receiverId : call.callerId)) return { error: 'Invalid call signal.' };
    this.emitToUser(data.receiverId, 'videoSignal', {
      callId: data.callId,
      senderId,
      signalType: data.signalType,
      payload: data.payload,
      negotiationId: data.negotiationId,
    });
  }
}

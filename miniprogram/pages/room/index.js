// pages/room/index.js
const app = getApp()
const db = wx.cloud.database()

// 将 cloud:// 头像链接批量转为 HTTPS 临时链接，失败则回退到本地头像
function resolveCloudAvatars(members) {
  const cloudUrls = []
  const indexMap = {}
  ;(members || []).forEach((m, i) => {
    if (m.avatarUrl && m.avatarUrl.startsWith('cloud://')) {
      indexMap[m.avatarUrl] = i
      cloudUrls.push(m.avatarUrl)
    }
  })
  if (cloudUrls.length === 0) return Promise.resolve(members)
  return new Promise(resolve => {
    wx.cloud.getTempFileURL({
      fileList: cloudUrls,
      success: res => {
        if (res.fileList) {
          res.fileList.forEach(f => {
            const idx = indexMap[f.fileID]
            if (idx !== undefined) {
              if (f.status === 0 && f.tempFileURL) {
                members[idx].avatarUrl = f.tempFileURL
              } else {
                // 获取失败（如 STORAGE_EXCEED_AUTHORITY），回退到本地头像
                members[idx].avatarUrl = '/images/avatars/avatar.png'
              }
            }
          })
        }
        resolve(members)
      },
      fail: () => resolve(members)
    })
  })
}

const LOCAL_AVATARS = Array.from({ length: 10 }, (_, index) => {
  if (index === 0) return '/images/avatars/avatar.png'
  return `/images/avatars/avatar${index}.png`
})
const JOIN_TIMEOUT_MS = 12000
const WATCH_FIRST_SNAPSHOT_TIMEOUT_MS = 10000

Page({
  data: {
    roomId: '',
    room: {},
    records: [],
    memberCount: 0,
    openid: '',
    isCreator: false,
    roomWatcher: null,
    recordWatcher: null,
    rawRecords: [],
    swipedRecordId: '',
    roomLoading: true,
    recordsLoading: true,
    showInviteModal: false,
    shortRoomNo: '',
    inviteCodeUrl: '',
    inviteCodeLoading: false,
    showTransferModal: false,
    transferMode: 'single',
    transferMe: {},
    transferCandidates: [],
    transferTarget: {},
    transferAmount: '',
    transferAmountFocus: false,
    transferKeyboardVisible: false,
    transferRemark: '',
    batchAmountMode: 'manual',
    batchSameAmount: '',
    batchTransferMembers: [],
    batchReceiverMap: {},
    isSubmittingTransfer: false,
    canSubmitTransfer: false,
    showProfileModal: false,
    editNickName: '',
    editAvatarUrl: '',
    isSavingProfile: false,
    canSaveProfile: false,
    showBackToTop: false
  },

  onLoad(options) {
    this.pageSessionId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    this.initAttempt = 0
    this.watchReconnectTimer = null
    this.watchReconnectAttempt = 0
    this.lastReconnectToastAt = 0
    this.roomWatchFirstSnapshotTimer = null
    this.recordWatchFirstSnapshotTimer = null
    this.pageAlive = true
    const roomId = this.resolveRoomIdFromOptions(options || {})
    this.logInfo('onLoad', {
      optionsKeys: Object.keys(options || {}),
      resolvedRoomId: roomId || '',
      hasScene: Boolean(options && options.scene),
      hasQ: Boolean(options && options.q)
    })
    if (!roomId) {
      this.logError('onLoad_invalid_room_id', { options })
      wx.showToast({ title: '房间参数无效', icon: 'none' })
      setTimeout(() => {
        wx.switchTab({ url: '/pages/index/index' })
      }, 300)
      return
    }
    this.setData({ roomId })
    this.initData()
  },

  onShow() {
    this.pageAlive = true
    this.logInfo('onShow', {
      hasRoomWatcher: Boolean(this.data.roomWatcher),
      hasRecordWatcher: Boolean(this.data.recordWatcher)
    })
    this.ensureWatchers()
  },

  onHide() {
    this.pageAlive = false
    this.logInfo('onHide')
    this.clearWatchReconnectTimer()
    this.clearWatchFirstSnapshotTimers()
    this.stopWatchers()
  },

  onUnload() {
    this.pageAlive = false
    this.logInfo('onUnload')
    this.clearWatchReconnectTimer()
    this.clearWatchFirstSnapshotTimers()
    this.stopWatchers()
    if (this.keyboardBlurTimer) {
      clearTimeout(this.keyboardBlurTimer)
      this.keyboardBlurTimer = null
    }
  },

  onPageScroll(e) {
    if (e.scrollTop > 500 && !this.data.showBackToTop) {
      this.setData({ showBackToTop: true })
    } else if (e.scrollTop <= 500 && this.data.showBackToTop) {
      this.setData({ showBackToTop: false })
    }
  },

  scrollToTop() {
    wx.pageScrollTo({
      scrollTop: 0,
      duration: 300
    })
  },

  onShareAppMessage() {
    return {
      title: `邀请你加入房间${this.data.room.roomNo || this.data.shortRoomNo}: ${this.data.room.name || ''}`,
      path: `/pages/room/index?id=${this.data.roomId}`
    }
  },

  getDebugMeta(extra = {}) {
    return {
      sessionId: this.pageSessionId,
      roomId: this.data.roomId,
      openidSuffix: (this.data.openid || '').slice(-4),
      initAttempt: this.initAttempt || 0,
      reconnectAttempt: this.watchReconnectAttempt || 0,
      ...extra
    }
  },

  logInfo(stage, extra = {}) {
    console.log('[room-debug]', stage, this.getDebugMeta(extra))
  },

  logError(stage, extra = {}) {
    console.error('[room-debug]', stage, this.getDebugMeta(extra))
  },

  initData() {
    this.initAttempt = (this.initAttempt || 0) + 1
    const initStartAt = Date.now()
    const openid = wx.getStorageSync('openid')
    this.logInfo('initData_start', {
      hasOpenid: Boolean(openid),
      hasUserInfo: Boolean(wx.getStorageSync('userInfo'))
    })
    if (!openid) {
      this.logError('initData_no_openid')
      wx.showToast({ title: '请先返回首页登录', icon: 'none' })
      setTimeout(() => {
        wx.switchTab({ url: '/pages/index/index' })
      }, 300)
      return
    }
    this.setData({
      openid,
      memberCount: 0,
      roomLoading: true,
      recordsLoading: true
    })
    this.clearWatchReconnectTimer()
    this.clearWatchFirstSnapshotTimers()
    this.joinRoomIfNeeded().then(() => {
      this.logInfo('initData_join_success', { costMs: Date.now() - initStartAt })
      this.watchReconnectAttempt = 0
      this.startWatchers()
    }).catch(err => {
      this.logError('initData_join_failed', {
        costMs: Date.now() - initStartAt,
        reason: err && err.reason,
        message: err && err.message
      })
      this.setData({
        roomLoading: false,
        recordsLoading: false
      })
      this.handleInitLoadFailure(err)
    })
  },

  handleInitLoadFailure(err) {
    const reason = err && err.reason
    this.logError('handleInitLoadFailure', {
      reason,
      message: err && err.message
    })
    let content = '进入房间失败，请重试'
    if (reason === 'join-timeout') {
      content = '加入房间超时，请检查网络后重试'
    } else if (reason === 'network') {
      content = '网络异常，请检查网络后重试'
    } else if (err && err.message) {
      content = err.message
    }
    wx.showModal({
      title: '连接异常',
      content,
      confirmText: '重试',
      cancelText: '首页',
      success: res => {
        this.logInfo('handleInitLoadFailure_action', { confirm: Boolean(res.confirm) })
        if (res.confirm) {
          this.initData()
        } else {
          wx.switchTab({ url: '/pages/index/index' })
        }
      }
    })
  },

  clearWatchReconnectTimer() {
    if (this.watchReconnectTimer) {
      clearTimeout(this.watchReconnectTimer)
      this.watchReconnectTimer = null
    }
  },

  clearWatchFirstSnapshotTimers() {
    if (this.roomWatchFirstSnapshotTimer) {
      clearTimeout(this.roomWatchFirstSnapshotTimer)
      this.roomWatchFirstSnapshotTimer = null
    }
    if (this.recordWatchFirstSnapshotTimer) {
      clearTimeout(this.recordWatchFirstSnapshotTimer)
      this.recordWatchFirstSnapshotTimer = null
    }
  },

  startRoomFirstSnapshotTimer() {
    if (this.roomWatchFirstSnapshotTimer) {
      clearTimeout(this.roomWatchFirstSnapshotTimer)
    }
    this.roomWatchFirstSnapshotTimer = setTimeout(() => {
      this.roomWatchFirstSnapshotTimer = null
      if (!this.pageAlive || !this.data.roomLoading) {
        return
      }
      this.logError('room_first_snapshot_timeout', {
        timeoutMs: WATCH_FIRST_SNAPSHOT_TIMEOUT_MS
      })
      this.setData({ roomLoading: false })
      this.scheduleWatchReconnect('room-first-snapshot')
    }, WATCH_FIRST_SNAPSHOT_TIMEOUT_MS)
  },

  startRecordFirstSnapshotTimer() {
    if (this.recordWatchFirstSnapshotTimer) {
      clearTimeout(this.recordWatchFirstSnapshotTimer)
    }
    this.recordWatchFirstSnapshotTimer = setTimeout(() => {
      this.recordWatchFirstSnapshotTimer = null
      if (!this.pageAlive || !this.data.recordsLoading) {
        return
      }
      this.logError('records_first_snapshot_timeout', {
        timeoutMs: WATCH_FIRST_SNAPSHOT_TIMEOUT_MS
      })
      this.setData({ recordsLoading: false })
      this.scheduleWatchReconnect('records-first-snapshot')
    }, WATCH_FIRST_SNAPSHOT_TIMEOUT_MS)
  },

  closeRoomWatcher() {
    if (!this.data.roomWatcher) {
      return
    }
    this.logInfo('closeRoomWatcher')
    try {
      this.data.roomWatcher.close()
    } catch (err) {
      this.logError('closeRoomWatcher_error', { err })
    }
    this.data.roomWatcher = null
  },

  closeRecordWatcher() {
    if (!this.data.recordWatcher) {
      return
    }
    this.logInfo('closeRecordWatcher')
    try {
      this.data.recordWatcher.close()
    } catch (err) {
      this.logError('closeRecordWatcher_error', { err })
    }
    this.data.recordWatcher = null
  },

  stopWatchers() {
    this.clearWatchFirstSnapshotTimers()
    this.closeRoomWatcher()
    this.closeRecordWatcher()
  },

  startWatchers() {
    this.logInfo('startWatchers')
    this.stopWatchers()
    this.startRoomFirstSnapshotTimer()
    this.startRecordFirstSnapshotTimer()
    this.watchRoom()
    this.watchRecords()
  },

  ensureWatchers() {
    if (!this.pageAlive || !this.data.roomId || !this.data.openid) {
      this.logInfo('ensureWatchers_skip', {
        pageAlive: this.pageAlive,
        hasRoomId: Boolean(this.data.roomId),
        hasOpenid: Boolean(this.data.openid)
      })
      return
    }
    if (!this.data.roomWatcher || !this.data.recordWatcher) {
      this.logInfo('ensureWatchers_recover', {
        hasRoomWatcher: Boolean(this.data.roomWatcher),
        hasRecordWatcher: Boolean(this.data.recordWatcher)
      })
      this.clearWatchReconnectTimer()
      this.watchReconnectAttempt = 0
      this.startWatchers()
    }
  },

  scheduleWatchReconnect(source) {
    if (!this.pageAlive || !this.data.roomId || !this.data.openid) {
      this.logInfo('scheduleWatchReconnect_skip', {
        source,
        pageAlive: this.pageAlive,
        hasRoomId: Boolean(this.data.roomId),
        hasOpenid: Boolean(this.data.openid)
      })
      return
    }
    if (this.watchReconnectTimer) {
      this.logInfo('scheduleWatchReconnect_pending', { source })
      return
    }
    const nextAttempt = this.watchReconnectAttempt + 1
    this.watchReconnectAttempt = nextAttempt
    this.notifyReconnectStatus(nextAttempt)
    const delay = Math.min(8000, 1000 * Math.pow(2, nextAttempt - 1))
    this.logError('scheduleWatchReconnect_set', { source, nextAttempt, delay })
    this.watchReconnectTimer = setTimeout(() => {
      this.watchReconnectTimer = null
      if (!this.pageAlive) {
        this.logInfo('scheduleWatchReconnect_abort_unalive', { source, nextAttempt })
        return
      }
      this.logError('scheduleWatchReconnect_fire', { source, nextAttempt })
      this.startWatchers()
    }, delay)
  },

  notifyReconnectStatus(attempt) {
    if (attempt < 2) {
      return
    }
    const now = Date.now()
    if (this.lastReconnectToastAt && now - this.lastReconnectToastAt < 4000) {
      return
    }
    this.lastReconnectToastAt = now
    wx.showToast({
      title: '网络不稳定，正在重连',
      icon: 'none',
      duration: 2000
    })
  },

  parseQuery(queryString) {
    const params = {}
    if (!queryString) return params
    queryString.split('&').forEach(item => {
      const [key, value = ''] = item.split('=')
      if (!key) return
      params[decodeURIComponent(key)] = decodeURIComponent(value)
    })
    return params
  },

  getAvatarBySeed(seed) {
    const text = String(seed || '')
    let hash = 0
    for (let i = 0; i < text.length; i++) {
      hash = (hash * 31 + text.charCodeAt(i)) % LOCAL_AVATARS.length
    }
    return LOCAL_AVATARS[Math.abs(hash) % LOCAL_AVATARS.length]
  },

  normalizeMemberAvatar(member) {
    if (member && member.avatarUrl) {
      return member
    }
    const seed = member && (member.userId || member.nickName)
    return {
      ...(member || {}),
      avatarUrl: this.getAvatarBySeed(seed)
    }
  },

  onAvatarError(e) {
    const { dataset } = e.currentTarget || {}
    const fallback = dataset.fallback || '/images/avatars/avatar.png'
    if (dataset.memberIndex !== undefined) {
      const key = `room.members[${dataset.memberIndex}].avatarUrl`
      this.setData({ [key]: fallback })
    } else if (dataset.field) {
      this.setData({ [dataset.field]: fallback })
    } else if (dataset.userId && dataset.list) {
      const list = this.data[dataset.list] || []
      const idx = list.findIndex(m => m.userId === dataset.userId)
      if (idx >= 0) {
        this.setData({ [`${dataset.list}[${idx}].avatarUrl`]: fallback })
      }
    }
  },

  getRecordTimestamp(createTime) {
    if (!createTime) return 0
    if (createTime instanceof Date) return createTime.getTime()
    if (typeof createTime === 'number') return createTime
    if (typeof createTime === 'string') {
      const ts = new Date(createTime).getTime()
      return Number.isNaN(ts) ? 0 : ts
    }
    if (typeof createTime === 'object') {
      if (typeof createTime.getTime === 'function') return createTime.getTime()
      if (typeof createTime.seconds === 'number') return createTime.seconds * 1000
      if (typeof createTime._seconds === 'number') return createTime._seconds * 1000
      if (createTime.$date) {
        const ts = new Date(createTime.$date).getTime()
        return Number.isNaN(ts) ? 0 : ts
      }
    }
    return 0
  },

  formatTimeString(createTime) {
    const date = new Date(this.getRecordTimestamp(createTime))
    if (Number.isNaN(date.getTime())) {
      return ''
    }
    return `${date.getMonth() + 1}-${date.getDate()} ${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
  },

  buildDisplayRecords(records, members) {
    const memberList = members || []
    return (records || [])
      .map(record => {
        const payer = memberList.find(m => m.userId === record.payerId)
        const receivers = (record.receivers || []).map(receiver => {
          const targetMember = memberList.find(member => member.userId === receiver.userId)
          return {
            ...receiver,
            nickName: receiver.nickName || (targetMember && targetMember.nickName) || '未知'
          }
        })
        return {
          ...record,
          receivers,
          timeStr: this.formatTimeString(record.createTime),
          payerName: payer ? payer.nickName : '未知'
        }
      })
      .sort((a, b) => this.getRecordTimestamp(b.createTime) - this.getRecordTimestamp(a.createTime))
      .map((record, index) => ({
        ...record,
        isLatest: index === 0
      }))
  },

  getTransferCandidates(members) {
    return (members || [])
      .filter(member => member.userId !== this.data.openid)
      .map(member => this.normalizeMemberAvatar(member))
  },

  syncBatchTransferMembers(candidates) {
    const candidateMap = new Map((candidates || []).map(member => [member.userId, member]))
    const batchTransferMembers = (this.data.batchTransferMembers || [])
      .filter(member => candidateMap.has(member.userId))
      .map(member => ({
        ...candidateMap.get(member.userId),
        amount: member.amount || ''
      }))
    const batchReceiverMap = {}
    batchTransferMembers.forEach(member => {
      batchReceiverMap[member.userId] = true
    })
    return {
      batchTransferMembers,
      batchReceiverMap
    }
  },

  parseSceneValue(scene) {
    if (!scene) return ''
    const decodedScene = decodeURIComponent(scene)
    if (!decodedScene) return ''
    if (decodedScene.includes('=')) {
      const sceneParams = this.parseQuery(decodedScene)
      return sceneParams.id || sceneParams.roomId || sceneParams.r || ''
    }
    return decodedScene
  },

  normalizeRoomId(roomId) {
    const nextRoomId = String(roomId || '').trim()
    if (!nextRoomId) return ''
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(nextRoomId)) return ''
    return nextRoomId
  },

  resolveRoomIdFromOptions(options) {
    const roomIdFromScene = this.parseSceneValue(options.scene || '')
    let roomIdFromQ = ''
    if (options.q) {
      const decodedQ = decodeURIComponent(options.q)
      const queryPart = decodedQ.includes('?') ? decodedQ.slice(decodedQ.indexOf('?') + 1) : decodedQ
      const qParams = this.parseQuery(queryPart)
      roomIdFromQ = qParams.id || qParams.roomId || this.parseSceneValue(qParams.scene || '')
    }
    const roomId = this.normalizeRoomId(options.id || options.roomId || roomIdFromScene || roomIdFromQ)
    return roomId
  },

  joinRoomIfNeeded() {
    return new Promise((resolve, reject) => {
      let finished = false
      const startAt = Date.now()
      const timeoutTimer = setTimeout(() => {
        if (finished) return
        finished = true
        this.logError('joinRoomIfNeeded_timeout', {
          timeoutMs: JOIN_TIMEOUT_MS,
          costMs: Date.now() - startAt
        })
        reject({ reason: 'join-timeout' })
      }, JOIN_TIMEOUT_MS)
      const { nickName, avatarUrl } = wx.getStorageSync('userInfo') || {}
      this.logInfo('joinRoomIfNeeded_start', {
        hasNickName: Boolean(nickName),
        hasAvatarUrl: Boolean(avatarUrl)
      })
      wx.cloud.callFunction({
        name: 'room',
        data: {
          action: 'join',
          roomId: this.data.roomId,
          nickName,
          avatarUrl
        }
      }).then(res => {
        if (finished) return
        finished = true
        clearTimeout(timeoutTimer)
        if (res.result && res.result.success) {
          this.logInfo('joinRoomIfNeeded_success', { costMs: Date.now() - startAt })
          resolve()
        } else {
          this.logError('joinRoomIfNeeded_fail', {
            costMs: Date.now() - startAt,
            result: res && res.result
          })
          wx.showToast({ title: res.result.message || '无法加入房间', icon: 'none' })
          reject({ reason: 'join-failed', message: res.result.message || '无法加入房间' })
        }
      }).catch(err => {
        if (finished) return
        finished = true
        clearTimeout(timeoutTimer)
        this.logError('joinRoomIfNeeded_error', {
          costMs: Date.now() - startAt,
          err
        })
        wx.showToast({ title: '网络异常，请重试', icon: 'none' })
        reject({ reason: 'network' })
      })
    })
  },

  fetchInviteCode() {
    if (!this.data.roomId || this.data.inviteCodeLoading || this.data.inviteCodeUrl) {
      return
    }
    this.setData({ inviteCodeLoading: true })
    wx.cloud.callFunction({
      name: 'room',
      data: {
        action: 'getInviteCode',
        roomId: this.data.roomId
      }
    }).then(res => {
      if (!res.result || !res.result.success || !res.result.codeBase64) {
        wx.showToast({ title: (res.result && res.result.message) || '生成邀请码失败', icon: 'none' })
        return
      }
      this.setData({ inviteCodeUrl: `data:image/png;base64,${res.result.codeBase64}` })
    }).catch(err => {
      const errorMsg = (err && err.errMsg) || ''
      if (errorMsg.includes('FunctionName not found')) {
        wx.showToast({ title: '请先部署最新 room 云函数', icon: 'none' })
        return
      }
      wx.showToast({ title: '网络异常，请重试', icon: 'none' })
    }).finally(() => {
      this.setData({ inviteCodeLoading: false })
    })
  },

  watchRoom() {
    this.logInfo('watchRoom_start')
    this.closeRoomWatcher()
    this.data.roomWatcher = db.collection('rooms').doc(this.data.roomId).watch({
      onChange: snapshot => {
        if (this.roomWatchFirstSnapshotTimer) {
          clearTimeout(this.roomWatchFirstSnapshotTimer)
          this.roomWatchFirstSnapshotTimer = null
        }
        this.watchReconnectAttempt = 0
        this.lastReconnectToastAt = 0
        this.clearWatchReconnectTimer()
        this.logInfo('watchRoom_onChange', {
          docCount: snapshot.docs.length
        })
        if (snapshot.docs.length > 0) {
          const room = snapshot.docs[0]
          
          // 若房间已结束，提示并返回首页或历史详情
          if (room.status === 1) {
            wx.showModal({
              title: '提示',
              content: '该房间已结束',
              showCancel: false,
              success: () => {
                wx.redirectTo({
                  url: `/pages/history_detail/index?id=${this.data.roomId}`
                })
              }
            })
            return
          }
          
          room.members = (room.members || []).map(member => this.normalizeMemberAvatar(member))
          room.members.sort((a, b) => b.score - a.score)
          resolveCloudAvatars(room.members).then(() => {
            const transferCandidates = this.getTransferCandidates(room.members)
            const batchTransferState = this.syncBatchTransferMembers(transferCandidates)
            this.setData({
              room,
              memberCount: room.members.length,
              isCreator: room.creatorId === this.data.openid,
              shortRoomNo: room.roomNo || this.data.roomId.slice(-4).toUpperCase(),
              roomLoading: false,
              transferCandidates,
              batchTransferMembers: batchTransferState.batchTransferMembers,
              batchReceiverMap: batchTransferState.batchReceiverMap,
              records: this.buildDisplayRecords(this.data.rawRecords, room.members)
            }, () => {
              this.updateTransferSubmitState()
            })
          })
          
          // 判断自己是否被踢出
          const amIMember = room.members.some(m => m.userId === this.data.openid)
          if (!amIMember && !this.data.isCreator) {
             wx.showModal({
              title: '提示',
              content: '您已被移出该房间',
              showCancel: false,
              success: () => {
                wx.switchTab({ url: '/pages/index/index' }) // 如果没有tabBar使用reLaunch
              }
            })
          }
        } else {
          this.logError('watchRoom_empty_snapshot')
          this.setData({ roomLoading: false })
          this.scheduleWatchReconnect('room-empty-snapshot')
        }
      },
      onError: err => {
        this.logError('watchRoom_error', { err })
        if (this.roomWatchFirstSnapshotTimer) {
          clearTimeout(this.roomWatchFirstSnapshotTimer)
          this.roomWatchFirstSnapshotTimer = null
        }
        this.data.roomWatcher = null
        this.setData({ roomLoading: false })
        this.scheduleWatchReconnect('room')
      }
    })
  },

  watchRecords() {
    this.logInfo('watchRecords_start')
    this.closeRecordWatcher()
    this.data.recordWatcher = db.collection('records')
      .where({ roomId: this.data.roomId })
      .orderBy('createTime', 'desc')
      .watch({
        onChange: snapshot => {
          if (this.recordWatchFirstSnapshotTimer) {
            clearTimeout(this.recordWatchFirstSnapshotTimer)
            this.recordWatchFirstSnapshotTimer = null
          }
          this.watchReconnectAttempt = 0
          this.lastReconnectToastAt = 0
          this.clearWatchReconnectTimer()
          const members = (this.data.room && this.data.room.members) || []
          const rawRecords = snapshot.docs || []
          this.logInfo('watchRecords_onChange', {
            recordCount: rawRecords.length,
            memberCount: members.length
          })
          const swipedRecordId = rawRecords.some(record => record._id === this.data.swipedRecordId) ? this.data.swipedRecordId : ''
          this.setData({
            rawRecords,
            swipedRecordId,
            records: this.buildDisplayRecords(rawRecords, members)
          })
          this.setData({ recordsLoading: false })
        },
        onError: err => {
          this.logError('watchRecords_error', { err })
          if (this.recordWatchFirstSnapshotTimer) {
            clearTimeout(this.recordWatchFirstSnapshotTimer)
            this.recordWatchFirstSnapshotTimer = null
          }
          this.data.recordWatcher = null
          this.setData({ recordsLoading: false })
          this.scheduleWatchReconnect('records')
        }
      })
  },

  onMemberTap(e) {
    const userId = e.currentTarget.dataset.id
    const member = (this.data.room.members || []).find(m => m.userId === userId)
    if (!member) return
    if (userId === this.data.openid) {
      this.openProfileModal()
      return
    }
    this.openSingleTransferModal(member)
  },

  getTransferSelf() {
    return this.normalizeMemberAvatar((this.data.room.members || []).find(m => m.userId === this.data.openid) || { userId: this.data.openid, nickName: '我' })
  },

  openSingleTransferModal(member) {
    const mySelf = this.getTransferSelf()
    this.setData({
      showTransferModal: true,
      transferMode: 'single',
      transferTarget: member,
      transferMe: mySelf,
      isTransferOut: true,
      transferAmount: '',
      transferAmountFocus: true,
      transferKeyboardVisible: false,
      transferRemark: '',
      batchTransferMembers: [],
      batchReceiverMap: {}
    }, () => {
      this.updateTransferSubmitState()
    })
  },

  openBatchTransferModal() {
    if (!this.data.transferCandidates.length) {
      wx.showToast({ title: '暂无可转账成员', icon: 'none' })
      return
    }
    this.setData({
      showTransferModal: true,
      transferMode: 'batch',
      transferMe: this.getTransferSelf(),
      transferTarget: {},
      isTransferOut: true,
      transferAmount: '',
      transferAmountFocus: false,
      transferKeyboardVisible: false,
      transferRemark: '',
      batchAmountMode: 'manual',
      batchSameAmount: '',
      batchTransferMembers: [],
      batchReceiverMap: {}
    }, () => {
      this.updateTransferSubmitState()
    })
  },

  closeTransferModal() {
    if (this.keyboardBlurTimer) {
      clearTimeout(this.keyboardBlurTimer)
      this.keyboardBlurTimer = null
    }
    this.setData({
      showTransferModal: false,
      transferMode: 'single',
      transferTarget: {},
      transferMe: {},
      transferAmount: '',
      transferAmountFocus: false,
      transferKeyboardVisible: false,
      transferRemark: '',
      batchAmountMode: 'manual',
      batchSameAmount: '',
      canSubmitTransfer: false,
      isTransferOut: true,
      batchTransferMembers: [],
      batchReceiverMap: {}
    })
  },

  toggleTransferDirection() {
    this.setData({
      isTransferOut: !this.data.isTransferOut
    })
  },

  onTransferAmountInput(e) {
    this.setData({ transferAmount: e.detail.value }, () => {
      this.updateTransferSubmitState()
    })
  },

  onTransferAmountFocus() {
    if (this.keyboardBlurTimer) {
      clearTimeout(this.keyboardBlurTimer)
      this.keyboardBlurTimer = null
    }
    if (!this.data.transferKeyboardVisible) {
      this.setData({ transferKeyboardVisible: true })
    }
  },

  onTransferAmountBlur() {
    if (this.keyboardBlurTimer) {
      clearTimeout(this.keyboardBlurTimer)
    }
    this.keyboardBlurTimer = setTimeout(() => {
      this.keyboardBlurTimer = null
      this.setData({ transferKeyboardVisible: false })
    }, 120)
  },

  onBatchMemberTap(e) {
    const userId = e.currentTarget.dataset.id
    const exists = (this.data.batchTransferMembers || []).some(member => member.userId === userId)
    let batchTransferMembers = []
    if (exists) {
      batchTransferMembers = (this.data.batchTransferMembers || []).filter(member => member.userId !== userId)
    } else {
      const candidate = (this.data.transferCandidates || []).find(member => member.userId === userId)
      if (!candidate) {
        return
      }
      batchTransferMembers = [
        ...(this.data.batchTransferMembers || []),
        {
          ...candidate,
          amount: ''
        }
      ]
    }
    const batchReceiverMap = {}
    batchTransferMembers.forEach(member => {
      batchReceiverMap[member.userId] = true
    })
    this.setData({
      batchTransferMembers,
      batchReceiverMap
    }, () => {
      this.updateTransferSubmitState()
    })
  },

  onBatchAmountFocus() {
    if (this.keyboardBlurTimer) {
      clearTimeout(this.keyboardBlurTimer)
      this.keyboardBlurTimer = null
    }
  },

  onBatchAmountBlur() {
    if (this.keyboardBlurTimer) {
      clearTimeout(this.keyboardBlurTimer)
      this.keyboardBlurTimer = null
    }
  },

  onBatchAmountInput(e) {
    const userId = e.currentTarget.dataset.id
    const batchTransferMembers = (this.data.batchTransferMembers || []).map(member => {
      if (member.userId !== userId) {
        return member
      }
      return {
        ...member,
        amount: e.detail.value
      }
    })
    this.setData({
      batchTransferMembers
    }, () => {
      this.updateTransferSubmitState()
    })
  },

  switchBatchAmountMode(e) {
    const mode = e.currentTarget.dataset.mode
    if (mode !== 'manual' && mode !== 'same') {
      return
    }
    if (mode === this.data.batchAmountMode) {
      return
    }
    if (mode === 'manual' && this.data.batchSameAmount) {
      const batchTransferMembers = (this.data.batchTransferMembers || []).map(member => ({
        ...member,
        amount: this.data.batchSameAmount
      }))
      this.setData({
        batchAmountMode: mode,
        batchTransferMembers
      }, () => {
        this.updateTransferSubmitState()
      })
      return
    }
    this.setData({
      batchAmountMode: mode
    }, () => {
      this.updateTransferSubmitState()
    })
  },

  onBatchSameAmountInput(e) {
    this.setData({
      batchSameAmount: e.detail.value
    }, () => {
      this.updateTransferSubmitState()
    })
  },

  onTransferRemarkInput(e) {
    this.setData({ transferRemark: e.detail.value })
  },

  onRecordTouchStart(e) {
    const touch = (e.changedTouches || [])[0]
    if (!touch) {
      return
    }
    this.recordTouchStartX = touch.clientX
    this.recordTouchStartY = touch.clientY
  },

  onRecordTouchEnd(e) {
    const touch = (e.changedTouches || [])[0]
    const recordId = e.currentTarget.dataset.id
    if (!touch || !recordId) {
      return
    }
    const deltaX = touch.clientX - (this.recordTouchStartX || touch.clientX)
    const deltaY = touch.clientY - (this.recordTouchStartY || touch.clientY)
    this.recordTouchStartX = 0
    this.recordTouchStartY = 0
    if (Math.abs(deltaY) > Math.abs(deltaX)) {
      return
    }
    if (deltaX <= -50) {
      if (this.data.swipedRecordId !== recordId) {
        this.setData({ swipedRecordId: recordId })
      }
      return
    }
    if (deltaX >= 30 && this.data.swipedRecordId === recordId) {
      this.setData({ swipedRecordId: '' })
      return
    }
    if (this.data.swipedRecordId && this.data.swipedRecordId !== recordId) {
      this.setData({ swipedRecordId: '' })
    }
  },

  closeRecordSwipe() {
    if (this.data.swipedRecordId) {
      this.setData({ swipedRecordId: '' })
    }
  },

  getTransferPayload() {
    if (this.data.transferMode === 'batch') {
      const isSameMode = this.data.batchAmountMode === 'same'
      const sameAmount = Number(this.data.batchSameAmount)
      const receivers = (this.data.batchTransferMembers || []).map(member => ({
        userId: member.userId,
        nickName: member.nickName,
        amount: isSameMode ? sameAmount : Number(member.amount)
      }))
      return {
        payerId: this.data.openid,
        receivers
      }
    }
    const payerId = this.data.isTransferOut ? this.data.openid : this.data.transferTarget.userId
    const receiverId = this.data.isTransferOut ? this.data.transferTarget.userId : this.data.openid
    const receiverName = this.data.isTransferOut ? this.data.transferTarget.nickName : this.data.transferMe.nickName
    return {
      payerId,
      receivers: [{
        userId: receiverId,
        nickName: receiverName,
        amount: Number(this.data.transferAmount)
        }]
    }
  },

  submitTransfer() {
    if (this.data.isSubmittingTransfer || !this.data.canSubmitTransfer) {
      return
    }
    const payload = this.getTransferPayload()
    const totalAmount = payload.receivers.reduce((sum, receiver) => sum + Number(receiver.amount || 0), 0)
    const doSubmit = () => {
      this.setData({ isSubmittingTransfer: true })
      wx.showLoading({ title: '提交中...' })
      wx.cloud.callFunction({
        name: 'record',
        data: {
          action: 'add',
          roomId: this.data.roomId,
          payerId: payload.payerId,
          receivers: payload.receivers,
          remark: this.data.transferRemark.trim()
        }
      }).then(res => {
        wx.hideLoading()
        if (!res.result || !res.result.success) {
          wx.showToast({ title: (res.result && res.result.message) || '记账失败', icon: 'none' })
          return
        }
        wx.showToast({ title: '记账成功' })
        this.closeTransferModal()
      }).catch(() => {
        wx.hideLoading()
        wx.showToast({ title: '网络异常，请重试', icon: 'none' })
      }).finally(() => {
        this.setData({ isSubmittingTransfer: false })
      })
    }
    if (totalAmount >= 100) {
      // 需求：去掉大额转账确认
      // doSubmit()
    }
    doSubmit()
  },

  openProfileModal() {
    const userInfo = wx.getStorageSync('userInfo') || {}
    this.setData({
      showProfileModal: true,
      editNickName: userInfo.nickName || '',
      editAvatarUrl: userInfo.avatarUrl || this.getAvatarBySeed(this.data.openid || userInfo.nickName || 'profile')
    }, () => {
      this.updateSaveProfileState()
    })
  },

  closeProfileModal() {
    this.setData({ showProfileModal: false, canSaveProfile: false })
  },

  onChooseProfileAvatar(e) {
    this.setData({ editAvatarUrl: e.detail.avatarUrl })
  },

  onProfileNicknameInput(e) {
    this.setData({ editNickName: e.detail.value }, () => {
      this.updateSaveProfileState()
    })
  },

  saveProfile() {
    if (this.data.isSavingProfile || !this.data.canSaveProfile) {
      return
    }
    const nickName = (this.data.editNickName || '').trim()
    if (!nickName) {
      wx.showToast({ title: '昵称不能为空', icon: 'none' })
      return
    }
    this.setData({ isSavingProfile: true })
    wx.showLoading({ title: '保存中...' })

    const doSave = (avatarUrl) => {
      wx.cloud.callFunction({
        name: 'login',
        data: {
          nickName,
          avatarUrl
        }
      }).then(res => {
        wx.hideLoading()
        if (!res.result || !res.result.success) {
          wx.showToast({ title: '保存失败', icon: 'none' })
          return
        }
        wx.setStorageSync('userInfo', res.result.user)
        wx.cloud.callFunction({
          name: 'room',
          data: {
            action: 'syncMemberProfile',
            roomId: this.data.roomId,
            nickName,
            avatarUrl
          }
        }).finally(() => {
          const room = this.data.room || {}
          const members = room.members || []
          const myIndex = members.findIndex(m => m.userId === this.data.openid)
          if (myIndex !== -1) {
            members[myIndex].nickName = nickName
            members[myIndex].avatarUrl = avatarUrl
            this.setData({
              ['room.members']: members,
              showProfileModal: false,
              isSavingProfile: false,
              canSaveProfile: false
            })
          }
          wx.showToast({ title: '保存成功', icon: 'success' })
        })
      }).catch(err => {
        wx.hideLoading()
        this.setData({ isSavingProfile: false })
        wx.showToast({ title: '网络异常', icon: 'none' })
      })
    }

    const currentAvatar = this.data.editAvatarUrl
    if (currentAvatar && !currentAvatar.startsWith('cloud://') && !currentAvatar.startsWith('/images/')) {
      const cloudPath = `avatars/${this.data.openid.substring(this.data.openid.length - 4)}_${Date.now()}.png`
      wx.cloud.uploadFile({
        cloudPath,
        filePath: currentAvatar,
        success: res => {
          doSave(res.fileID)
        },
        fail: err => {
          wx.hideLoading()
          this.setData({ isSavingProfile: false })
          console.error('上传头像失败', err)
          wx.showToast({ title: '上传头像失败', icon: 'none' })
        }
      })
    } else {
      doSave(currentAvatar)
    }
  },

  updateTransferSubmitState() {
    let canSubmitTransfer = false
    if (this.data.transferMode === 'batch') {
      const hasMembers = (this.data.batchTransferMembers || []).length > 0
      if (this.data.batchAmountMode === 'same') {
        const amount = Number(this.data.batchSameAmount)
        canSubmitTransfer = hasMembers && Number.isInteger(amount) && amount > 0
      } else {
        canSubmitTransfer = hasMembers && (this.data.batchTransferMembers || []).every(member => {
          const amount = Number(member.amount)
          return Number.isInteger(amount) && amount > 0
        })
      }
    } else {
      const amount = Number(this.data.transferAmount)
      canSubmitTransfer = Number.isInteger(amount) && amount > 0 && !!this.data.transferTarget.userId
    }
    this.setData({ canSubmitTransfer })
  },

  updateSaveProfileState() {
    this.setData({ canSaveProfile: !!(this.data.editNickName || '').trim() })
  },

  showCreatorActions() {
    wx.showActionSheet({
      itemList: ['清空所有记录', '结束房间'],
      itemColor: '#F04438',
      success: res => {
        if (res.tapIndex === 0) {
          this.clearRecords()
        } else if (res.tapIndex === 1) {
          this.endRoom()
        }
      }
    })
  },

  leaveRoom() {
    if (this.data.isCreator) {
      wx.showToast({ title: '房主请先结束房间', icon: 'none' })
      return
    }
    wx.showModal({
      title: '退出房间',
      content: '退出后将无法继续参与该房间记账，确认退出吗？',
      success: res => {
        if (!res.confirm) return
        wx.showLoading({ title: '处理中...' })
        wx.cloud.callFunction({
          name: 'room',
          data: {
            action: 'leave',
            roomId: this.data.roomId
          }
        }).then(r => {
          wx.hideLoading()
          if (!r.result || !r.result.success) {
            wx.showToast({ title: (r.result && r.result.message) || '退出失败', icon: 'none' })
            return
          }
          wx.showToast({ title: '已退出房间' })
          setTimeout(() => {
            wx.switchTab({ url: '/pages/index/index' })
          }, 200)
        }).catch(() => {
          wx.hideLoading()
          wx.showToast({ title: '网络异常，请重试', icon: 'none' })
        })
      }
    })
  },

  openInviteModal() {
    this.setData({
      showInviteModal: true,
      shortRoomNo: (this.data.room && this.data.room.roomNo) || this.data.roomId.slice(-4).toUpperCase()
    })
    this.fetchInviteCode()
  },

  closeInviteModal() {
    this.setData({ showInviteModal: false })
  },

  noop() {},

  addVirtualMember() {
    if (!this.data.isCreator) {
      wx.showToast({ title: '仅房主可添加虚拟成员', icon: 'none' })
      return
    }
    wx.showModal({
      title: '添加虚拟成员',
      editable: true,
      placeholderText: '输入虚拟成员名称',
      success: res => {
        if (!res.confirm) return
        const virtualName = (res.content || '').trim()
        if (!virtualName) {
          wx.showToast({ title: '名称不能为空', icon: 'none' })
          return
        }
        if (virtualName.length > 12) {
          wx.showToast({ title: '名称最多12字', icon: 'none' })
          return
        }
        wx.showLoading({ title: '添加中...' })
        wx.cloud.callFunction({
          name: 'room',
          data: {
            action: 'addVirtualMember',
            roomId: this.data.roomId,
            virtualName
          }
        }).then(r => {
          if (!r.result || !r.result.success) {
            const message = (r.result && r.result.message) || '添加失败'
            if (message.includes('未知的 action')) {
              this.addVirtualMemberFallback(virtualName)
              return
            }
            wx.hideLoading()
            wx.showToast({ title: message, icon: 'none' })
            return
          }
          wx.hideLoading()
          wx.showToast({ title: '添加成功' })
          this.closeInviteModal()
        }).catch(() => {
          wx.hideLoading()
          wx.showToast({ title: '网络异常', icon: 'none' })
        })
      }
    })
  },

  addVirtualMemberFallback(virtualName) {
    const _ = db.command
    const virtualId = `virtual_${Date.now()}_${Math.floor(Math.random() * 1000)}`
    const randomAvatarIndex = Math.floor(Math.random() * 10)
    const virtualAvatarUrl = randomAvatarIndex === 0 ? '/images/avatars/avatar.png' : `/images/avatars/avatar${randomAvatarIndex}.png`
    
    db.collection('rooms').doc(this.data.roomId).update({
      data: {
        members: _.push([{
          userId: virtualId,
          nickName: virtualName,
          avatarUrl: virtualAvatarUrl,
          score: 0,
          joinTime: db.serverDate()
        }]),
        updateTime: db.serverDate()
      }
    }).then(() => {
      wx.hideLoading()
      wx.showToast({ title: '添加成功' })
      this.closeInviteModal()
    }).catch(() => {
      wx.hideLoading()
      wx.showToast({ title: '请先部署最新 room 云函数', icon: 'none' })
    })
  },

  editRoomName() {
    if (!this.data.isCreator) {
      wx.showToast({ title: '仅房主可修改房间名', icon: 'none' })
      return
    }
    wx.showModal({
      title: '修改房间名称',
      editable: true,
      placeholderText: '请输入新的房间名称',
      content: this.data.room.name || '',
      success: res => {
        if (!res.confirm) return
        const roomName = (res.content || '').trim()
        if (!roomName) {
          wx.showToast({ title: '房间名不能为空', icon: 'none' })
          return
        }
        if (roomName.length > 20) {
          wx.showToast({ title: '房间名最多20字', icon: 'none' })
          return
        }
        wx.showLoading({ title: '保存中...' })
        wx.cloud.callFunction({
          name: 'room',
          data: { action: 'rename', roomId: this.data.roomId, roomName }
        }).then(r => {
          wx.hideLoading()
          if (!r.result || !r.result.success) {
            wx.showToast({ title: (r.result && r.result.message) || '修改失败', icon: 'none' })
            return
          }
          wx.showToast({ title: '修改成功' })
        }).catch(() => {
          wx.hideLoading()
          wx.showToast({ title: '网络异常', icon: 'none' })
        })
      }
    })
  },

  clearRecords() {
    wx.showModal({
      title: '清空记录',
      content: '清空后所有成员分数将恢复为0，且流水不可恢复，确认清空吗？',
      success: res => {
        if (res.confirm) {
          wx.showLoading({ title: '处理中...' })
          wx.cloud.callFunction({
            name: 'room',
            data: { action: 'clear', roomId: this.data.roomId }
          }).then(res => {
            wx.hideLoading()
            if (!res.result.success) {
              wx.showToast({ title: res.result.message || '操作失败', icon: 'none' })
            }
          }).catch(() => wx.hideLoading())
        }
      }
    })
  },

  endRoom() {
    wx.showModal({
      title: '结束房间',
      content: '结束后将归档至历史记录，不可再进行记账操作，确认结束吗？',
      success: res => {
        if (res.confirm) {
          wx.showLoading({ title: '处理中...' })
          wx.cloud.callFunction({
            name: 'room',
            data: { action: 'end', roomId: this.data.roomId }
          }).then(res => {
            wx.hideLoading()
            if (!res.result.success) {
              wx.showToast({ title: res.result.message || '操作失败', icon: 'none' })
            }
          }).catch(() => wx.hideLoading())
        }
      }
    })
  },

  kickMember(e) {
    const targetId = e.currentTarget.dataset.id
    wx.showModal({
      title: '踢出成员',
      content: '确认将该成员移出房间？其当前分数将被保留但不参与后续记账。',
      success: res => {
        if (res.confirm) {
          wx.showLoading({ title: '处理中...' })
          wx.cloud.callFunction({
            name: 'room',
            data: { action: 'kick', roomId: this.data.roomId, targetOpenid: targetId }
          }).then(res => {
            wx.hideLoading()
            if (!res.result.success) {
              wx.showToast({ title: res.result.message || '操作失败', icon: 'none' })
            }
          }).catch(() => wx.hideLoading())
        }
      }
    })
  },

  revokeLatestRecord() {
    if (!this.data.records.length) {
      wx.showToast({ title: '暂无可撤销流水', icon: 'none' })
      return
    }
    wx.showModal({
      title: '撤销最新一笔',
      content: '确认撤销最新一笔流水？',
      success: confirmRes => {
        if (!confirmRes.confirm) return
        wx.showLoading({ title: '处理中...' })
        wx.cloud.callFunction({
          name: 'record',
          data: { action: 'revoke', roomId: this.data.roomId }
        }).then(r => {
          wx.hideLoading()
          if (!r.result.success) wx.showToast({ title: r.result.message || '撤销失败', icon: 'none' })
        }).catch(() => {
          wx.hideLoading()
          wx.showToast({ title: '网络异常，请重试', icon: 'none' })
        })
      }
    })
  },

  deleteRecord(e) {
    const recordId = e.currentTarget.dataset.id
    this.setData({ swipedRecordId: '' })
    wx.showModal({
      title: '删除记录',
      content: '删除后分数将恢复至该笔记账前状态，确认删除？',
      success: confirmRes => {
        if (!confirmRes.confirm) return
        wx.showLoading({ title: '处理中...' })
        wx.cloud.callFunction({
          name: 'record',
          data: { action: 'delete', roomId: this.data.roomId, recordId }
        }).then(r => {
          wx.hideLoading()
          if (!r.result.success) wx.showToast({ title: r.result.message || '删除失败', icon: 'none' })
        }).catch(() => {
          wx.hideLoading()
          wx.showToast({ title: '网络异常，请重试', icon: 'none' })
        })
      }
    })
  }
})

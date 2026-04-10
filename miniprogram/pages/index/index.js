// pages/index/index.js
const app = getApp()

Page({
  data: {
    hasUserInfo: false,
    userInfo: null,
    shortOpenId: '',
    activeRoom: null,
    recentRooms: [],
    winRate: 0,
    showCreateConflictModal: false,
    conflictRoomId: '',
    isCreatingRoom: false
  },

  onShow() {
    this.checkLoginStatus()
  },

  onPullDownRefresh() {
    if (!this.data.hasUserInfo) {
      wx.stopPullDownRefresh()
      return
    }
    Promise.all([
      this.refreshUserStats(),
      this.fetchRecentRooms()
    ]).finally(() => {
      wx.stopPullDownRefresh()
    })
  },

  onShareAppMessage() {
    return {
      title: '极简牌局记账工具',
      path: '/pages/index/index'
    }
  },

  checkLoginStatus() {
    const userInfo = wx.getStorageSync('userInfo')
    const openid = wx.getStorageSync('openid')
    if (userInfo && openid) {
      const winRate = this.getWinRate(userInfo)
      this.setData({
        hasUserInfo: true,
        userInfo,
        shortOpenId: openid.substring(openid.length - 4), // 截取后4位作为ID展示
        winRate
      })
      this.fetchRecentRooms()
      this.refreshUserStats()
      return
    }
    this.initUserSession()
  },

  getWinRate(userInfo) {
    if (!userInfo || userInfo.totalGames <= 0) {
      return 0
    }
    const winGames = userInfo.winGames || 0
    const totalGames = userInfo.totalGames || 0
    const drawGames = userInfo.drawGames || 0
    const validGames = totalGames - drawGames
    if (validGames <= 0) {
      return 0
    }
    const rate = Math.round((winGames / validGames) * 100)
    return rate
  },

  refreshUserStats() {
    if (!this.data.hasUserInfo) {
      return Promise.resolve()
    }
    return wx.cloud.callFunction({
      name: 'login',
      data: {}
    }).then(res => {
      if (!res.result || !res.result.success || !res.result.user) {
        return
      }
      const latestUserInfo = res.result.user
      const latestOpenId = res.result.openid || wx.getStorageSync('openid')
      wx.setStorageSync('userInfo', latestUserInfo)
      if (latestOpenId) {
        wx.setStorageSync('openid', latestOpenId)
      }
      this.setData({
        hasUserInfo: true,
        userInfo: latestUserInfo,
        shortOpenId: latestOpenId ? latestOpenId.substring(latestOpenId.length - 4) : this.data.shortOpenId,
        winRate: this.getWinRate(latestUserInfo)
      })
    }).catch(err => {
      console.error(err)
    })
  },

  initUserSession() {
    wx.showLoading({ title: '登录中...' })
    wx.cloud.callFunction({
      name: 'login',
      data: {}
    }).then(res => {
      wx.hideLoading()
      if (res.result && res.result.success) {
        const userInfo = res.result.user
        wx.setStorageSync('userInfo', userInfo)
        wx.setStorageSync('openid', res.result.openid)
        const winRate = this.getWinRate(userInfo)
        this.setData({
          hasUserInfo: true,
          userInfo,
          shortOpenId: res.result.openid.substring(res.result.openid.length - 4),
          winRate
        })
        this.fetchRecentRooms()
      } else {
        wx.showToast({ title: '登录失败', icon: 'none' })
      }
    }).catch(err => {
      wx.hideLoading()
      console.error(err)
      wx.showToast({ title: '网络异常', icon: 'none' })
    })
  },

  onAvatarError(e) {
    const { dataset } = e.currentTarget || {}
    const fallback = dataset.fallback || '/images/avatar.png'
    if (dataset.field) {
      this.setData({ [dataset.field]: fallback })
    }
  },

  onChooseAvatar(e) {
    const { avatarUrl } = e.detail
    wx.showLoading({ title: '上传中...' })
    const cloudPath = `avatars/${this.data.shortOpenId}_${Date.now()}.png`
    wx.cloud.uploadFile({
      cloudPath,
      filePath: avatarUrl,
      success: res => {
        wx.hideLoading()
        this.updateUserProfile({ avatarUrl: res.fileID })
      },
      fail: err => {
        wx.hideLoading()
        console.error('上传头像失败', err)
        wx.showToast({ title: '上传失败', icon: 'none' })
      }
    })
  },

  onInputNickname(e) {
    const nickName = e.detail.value
    if (!nickName) return
    this.updateUserProfile({ nickName })
  },

  updateUserProfile(data) {
    wx.cloud.callFunction({
      name: 'login',
      data: data
    }).then(res => {
      if (res.result && res.result.success) {
        const userInfo = res.result.user
        wx.setStorageSync('userInfo', userInfo)
        this.setData({ userInfo })
      }
    })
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

  extractRoomIdFromScanResult(rawResult, depth = 0) {
    if (!rawResult) return ''
    if (depth > 1) return ''
    const result = String(rawResult).trim()
    if (!result) return ''
    if (!result.includes('?') && !result.includes('scene=') && !result.includes('id=') && !result.includes('/')) {
      return result
    }
    const queryStart = result.indexOf('?')
    const queryString = queryStart >= 0 ? result.slice(queryStart + 1) : result
    const params = this.parseQuery(queryString)
    const fromQ = params.q ? this.extractRoomIdFromScanResult(decodeURIComponent(params.q), depth + 1) : ''
    const fromScene = this.parseSceneValue(params.scene || '')
    return params.id || params.roomId || fromScene || fromQ || ''
  },

  normalizeRoomId(roomId) {
    const nextRoomId = String(roomId || '').trim()
    if (!nextRoomId) return ''
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(nextRoomId)) return ''
    return nextRoomId
  },

  scanToJoin() {
    wx.scanCode({
      success: (res) => {
        const parsedRoomId = this.extractRoomIdFromScanResult(res.result)
        const roomId = this.normalizeRoomId(parsedRoomId)
        if (roomId) {
          wx.navigateTo({ url: `/pages/room/index?id=${roomId}` })
          return
        }
        wx.showToast({ title: '无效的房间码', icon: 'none' })
      },
      fail: (err) => {
        if (String((err && err.errMsg) || '').includes('cancel')) {
          return
        }
        wx.showToast({ title: '扫码失败，请重试', icon: 'none' })
      }
    })
  },

  createRoom() {
    if (this.data.isCreatingRoom) {
      return
    }
    const activeRoomId = this.data.activeRoom && this.data.activeRoom._id
    if (activeRoomId) {
      this.showCreateRoomConflictModal(activeRoomId)
      return
    }
    this.requestCreateRoom(false)
  },

  showCreateRoomConflictModal(roomId) {
    if (!roomId) {
      wx.showToast({ title: '未找到进行中房间', icon: 'none' })
      return
    }
    this.setData({
      showCreateConflictModal: true,
      conflictRoomId: roomId
    })
  },

  closeCreateConflictModal() {
    this.setData({
      showCreateConflictModal: false,
      conflictRoomId: ''
    })
  },

  handleCreateConflictEnterRoom() {
    const roomId = this.data.conflictRoomId
    this.closeCreateConflictModal()
    if (!roomId) {
      wx.showToast({ title: '房间信息已失效', icon: 'none' })
      return
    }
    wx.navigateTo({
      url: `/pages/room/index?id=${roomId}`
    })
  },

  handleCreateConflictConfirmCreate() {
    this.closeCreateConflictModal()
    this.requestCreateRoom(true)
  },

  requestCreateRoom(forceCreate) {
    if (this.data.isCreatingRoom) {
      return
    }
    this.setData({ isCreatingRoom: true })
    wx.showLoading({ title: '创建中...' })
    const { nickName, avatarUrl } = this.data.userInfo
    const roomName = ''
    let finished = false
    const timeoutTimer = setTimeout(() => {
      if (finished) return
      finished = true
      this.setData({ isCreatingRoom: false })
      wx.hideLoading()
      wx.showToast({ title: '请求超时，请重试', icon: 'none' })
    }, 12000)
    
    wx.cloud.callFunction({
      name: 'room',
      data: {
        action: 'create',
        roomName,
        nickName,
        avatarUrl,
        forceCreate
      }
    }).then(res => {
      if (finished) return
      finished = true
      clearTimeout(timeoutTimer)
      this.setData({ isCreatingRoom: false })
      wx.hideLoading()
      if (res.result && res.result.success) {
        wx.navigateTo({
          url: `/pages/room/index?id=${res.result.roomId}`
        })
      } else if (res.result && res.result.code === 'ACTIVE_ROOM_EXISTS' && res.result.roomId) {
        this.showCreateRoomConflictModal(res.result.roomId)
      } else {
        const message = (res.result && res.result.message) ? res.result.message : '创建失败，请重试'
        wx.showToast({ title: message, icon: 'none' })
      }
    }).catch(err => {
      if (finished) return
      finished = true
      clearTimeout(timeoutTimer)
      this.setData({ isCreatingRoom: false })
      wx.hideLoading()
      console.error(err)
      wx.showToast({ title: '网络异常', icon: 'none' })
    })
  },

  fetchRecentRooms() {
    const openid = wx.getStorageSync('openid')
    if (!openid) return Promise.resolve()
    
    const db = wx.cloud.database()
    const _ = db.command
    
    // Fetch active room
    const pActive = db.collection('rooms')
      .where({
        status: 0, // 进行中
        'members.userId': openid
      })
      .orderBy('createTime', 'desc')
      .limit(1)
      .get()

    // Fetch ended rooms
    const pEnded = db.collection('rooms')
      .where({
        status: 1, // 已结束
        'members.userId': openid
      })
      .orderBy('endTime', 'desc')
      .limit(3)
      .get()
      
    return Promise.all([pActive, pEnded])
      .then(([activeRes, endedRes]) => {
        let activeRoom = null
        if (activeRes.data && activeRes.data.length > 0) {
          const room = activeRes.data[0]
          const myData = room.members.find(m => m.userId === openid)
          const date = new Date(room.createTime)
          const dateStr = `${date.getMonth() + 1}月${date.getDate()}日 ${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
          activeRoom = {
            _id: room._id,
            name: room.name,
            roomNo: room.roomNo || '',
            dateStr,
            myScore: myData ? myData.score : 0,
            memberCount: (room.members || []).length,
            status: 0
          }
        }

        const rooms = endedRes.data.map(room => {
          const myData = room.members.find(m => m.userId === openid)
          const date = new Date(room.endTime)
          const dateStr = `${date.getMonth() + 1}月${date.getDate()}日 ${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
          return {
            _id: room._id,
            name: room.name,
            dateStr,
            myScore: myData ? myData.score : 0,
            status: 1
          }
        })
        
        this.setData({ 
          activeRoom,
          recentRooms: rooms 
        })
      })
      .catch(console.error)
  },

  goToHistory() {
    wx.navigateTo({
      url: '/pages/history/index'
    })
  },

  goToActiveRoom() {
    if (!this.data.activeRoom || !this.data.activeRoom._id) {
      return
    }
    wx.navigateTo({
      url: `/pages/room/index?id=${this.data.activeRoom._id}`
    })
  },

  goToRoomDetail(e) {
    const id = e.currentTarget.dataset.id
    const status = e.currentTarget.dataset.status
    if (status === 0) {
      wx.navigateTo({
        url: `/pages/room/index?id=${id}`
      })
    } else {
      wx.navigateTo({
        url: `/pages/history_detail/index?id=${id}`
      })
    }
  }
})

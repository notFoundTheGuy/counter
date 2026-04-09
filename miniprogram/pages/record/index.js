// pages/record/index.js
Page({
  data: {
    roomId: '',
    members: [],
    payer: {},
    receiver: {},
    amount: '',
    remark: '',
    canSubmit: false,
    openid: ''
  },

  onLoad(options) {
    if (options.roomId) {
      this.setData({ roomId: options.roomId })
      const members = wx.getStorageSync('currentRoomMembers') || []
      const openid = wx.getStorageSync('openid')
      
      let initialPayer = {}
      let initialReceiver = {}
      
      if (members.length > 0) {
        // 默认当前用户为 payer
        initialPayer = members.find(m => m.userId === openid) || members[0]
        initialReceiver = members.find(m => m.userId !== initialPayer.userId) || {}
      }

      this.setData({
        members,
        openid,
        payer: initialPayer,
        receiver: initialReceiver
      })
    }
  },

  onShareAppMessage() {
    return {
      title: '记账中，快来一起对账',
      path: `/pages/room/index?id=${this.data.roomId}`
    }
  },

  onAvatarError(e) {
    const { dataset } = e.currentTarget || {}
    const fallback = dataset.fallback || '/images/avatar.png'
    if (dataset.field) {
      this.setData({ [dataset.field]: fallback })
    }
  },

  cancelRecord() {
    wx.navigateBack()
  },

  showPayerPicker() {
    const itemList = this.data.members.map(m => m.nickName)
    wx.showActionSheet({
      itemList,
      success: (res) => {
        const selected = this.data.members[res.tapIndex]
        this.setData({ payer: selected })
        // 如果 payer 和 receiver 相同，清空 receiver
        if (selected.userId === this.data.receiver.userId) {
          this.setData({ receiver: {} })
        }
        this.checkSubmit()
      }
    })
  },

  showReceiverPicker() {
    const availableMembers = this.data.members.filter(m => m.userId !== this.data.payer.userId)
    if (availableMembers.length === 0) return
    
    const itemList = availableMembers.map(m => m.nickName)
    wx.showActionSheet({
      itemList,
      success: (res) => {
        this.setData({ receiver: availableMembers[res.tapIndex] })
        this.checkSubmit()
      }
    })
  },

  swapRoles() {
    if (!this.data.payer.userId || !this.data.receiver.userId) return
    const temp = this.data.payer
    this.setData({
      payer: this.data.receiver,
      receiver: temp
    })
  },

  onAmountInput(e) {
    this.setData({ amount: e.detail.value })
    this.checkSubmit()
  },

  increaseAmount() {
    let val = parseInt(this.data.amount) || 0
    this.setData({ amount: String(val + 10) })
    this.checkSubmit()
  },

  decreaseAmount() {
    let val = parseInt(this.data.amount) || 0
    if (val >= 10) {
      this.setData({ amount: String(val - 10) })
    } else {
      this.setData({ amount: '0' })
    }
    this.checkSubmit()
  },

  onRemarkInput(e) {
    this.setData({ remark: e.detail.value })
  },

  checkSubmit() {
    const val = parseInt(this.data.amount)
    const valid = this.data.payer.userId && this.data.receiver.userId && val > 0
    this.setData({ canSubmit: valid })
  },

  submitRecord() {
    if (!this.data.canSubmit) return
    
    const val = parseInt(this.data.amount)

    if (val >= 100) {
      wx.showModal({
        title: '大额确认',
        content: `确认支出 ${val} 分？`,
        success: res => {
          if (res.confirm) {
            this.doSubmit(val)
          }
        }
      })
    } else {
      this.doSubmit(val)
    }
  },

  doSubmit(amount) {
    wx.showLoading({ title: '提交中...' })
    
    const receiversData = [{
      userId: this.data.receiver.userId,
      nickName: this.data.receiver.nickName,
      amount: amount
    }]

    wx.cloud.callFunction({
      name: 'record',
      data: {
        action: 'add',
        roomId: this.data.roomId,
        payerId: this.data.payer.userId,
        receivers: receiversData,
        remark: this.data.remark.trim()
      }
    }).then(res => {
      wx.hideLoading()
      if (res.result && res.result.success) {
        wx.showToast({ title: '记账成功' })
        setTimeout(() => {
          wx.navigateBack()
        }, 800)
      } else {
        wx.showToast({ title: res.result.message || '记账失败', icon: 'none' })
      }
    }).catch(err => {
      wx.hideLoading()
      console.error(err)
      wx.showToast({ title: '网络异常', icon: 'none' })
    })
  }
})

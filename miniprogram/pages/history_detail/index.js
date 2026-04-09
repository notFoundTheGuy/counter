// pages/history_detail/index.js

// 将 cloud:// 头像链接批量转为 HTTPS 临时链接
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
            if (f.tempFileURL && indexMap[f.fileID] !== undefined) {
              members[indexMap[f.fileID]].avatarUrl = f.tempFileURL
            }
          })
        }
        resolve(members)
      },
      fail: () => resolve(members)
    })
  })
}

Page({
  data: {
    roomId: '',
    room: {},
    records: [],
    showBackToTop: false
  },

  onLoad(options) {
    if (options.id) {
      this.setData({ roomId: options.id })
      this.fetchData()
    }
  },

  onShareAppMessage() {
    return {
      title: `战绩分享: ${this.data.room.name || ''}`,
      path: `/pages/history_detail/index?id=${this.data.roomId}`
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

  onAvatarError(e) {
    const { dataset } = e.currentTarget || {}
    const fallback = dataset.fallback || '/images/avatar.png'
    if (dataset.memberIndex !== undefined) {
      const key = `room.members[${dataset.memberIndex}].avatarUrl`
      this.setData({ [key]: fallback })
    }
  },

  fetchData() {
    wx.showLoading({ title: '加载中...' })
    const db = wx.cloud.database()
    
    // 获取房间信息
    db.collection('rooms').doc(this.data.roomId).get().then(res => {
      const room = res.data
      room.members.sort((a, b) => b.score - a.score)
      const date = new Date(room.endTime)
      room.dateStr = `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, '0')}-${date.getDate().toString().padStart(2, '0')} ${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`

      return resolveCloudAvatars(room.members).then(() => {
        this.setData({ room })
      })
    }).then(() => {
      // 获取流水
      return db.collection('records')
        .where({ roomId: this.data.roomId })
        .orderBy('createTime', 'desc')
        .get()
    }).then(res => {
      wx.hideLoading()
      const records = res.data.map(record => {
        const date = new Date(record.createTime)
        const timeStr = `${date.getMonth() + 1}-${date.getDate()} ${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
        
        const payer = this.data.room.members.find(m => m.userId === record.payerId)
        const payerName = payer ? payer.nickName : '未知'
        const receivers = (record.receivers || []).map(receiver => {
          const member = this.data.room.members.find(item => item.userId === receiver.userId)
          return {
            ...receiver,
            nickName: receiver.nickName || (member && member.nickName) || '未知'
          }
        })
        
        return {
          ...record,
          receivers,
          timeStr,
          payerName
        }
      })
      this.setData({ records })
    }).catch(err => {
      wx.hideLoading()
      console.error(err)
      wx.showToast({ title: '加载失败', icon: 'none' })
    })
  }
})

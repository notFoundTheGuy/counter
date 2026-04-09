// pages/history/index.js
Page({
  data: {
    historyList: []
  },

  onShow() {
    this.fetchHistory()
  },

  onShareAppMessage() {
    return {
      title: '我的历史战绩，来看看',
      path: '/pages/history/index'
    }
  },

  fetchHistory() {
    const openid = wx.getStorageSync('openid')
    if (!openid) return

    wx.showLoading({ title: '加载中...' })
    const db = wx.cloud.database()
    
    db.collection('rooms')
      .where({
        status: 1, // 已结束
        'members.userId': openid
      })
      .orderBy('endTime', 'desc')
      .get()
      .then(res => {
        wx.hideLoading()
        const rooms = res.data.map(room => {
          const myData = room.members.find(m => m.userId === openid)
          const date = new Date(room.endTime)
          const dateStr = `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, '0')}-${date.getDate().toString().padStart(2, '0')} ${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
          
          return {
            _id: room._id,
            name: room.name,
            dateStr,
            memberCount: room.members.length,
            myScore: myData ? myData.score : 0
          }
        })
        this.setData({ historyList: rooms })
      })
      .catch(err => {
        wx.hideLoading()
        console.error(err)
        wx.showToast({ title: '加载失败', icon: 'none' })
      })
  },

  goToDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({
      url: `/pages/history_detail/index?id=${id}`
    })
  }
})

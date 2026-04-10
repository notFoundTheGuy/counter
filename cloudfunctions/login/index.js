// 云函数入口文件
const cloud = require('wx-server-sdk')

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
})

const db = cloud.database()
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const LOCAL_AVATARS = Array.from({ length: 10 }, (_, index) => {
  if (index === 0) return '/images/avatars/avatar.png'
  return `/images/avatars/avatar${index}.png`
})

const pickRandomLocalAvatar = () => {
  const index = Math.floor(Math.random() * LOCAL_AVATARS.length)
  return LOCAL_AVATARS[index]
}

const createDefaultNickName = () => {
  let suffix = ''
  for (let i = 0; i < 4; i++) {
    suffix += LETTERS[Math.floor(Math.random() * LETTERS.length)]
  }
  return `微信用户${suffix}`
}

const normalizeNickName = (...candidates) => {
  for (const candidate of candidates) {
    const value = String(candidate || '').trim()
    if (value) {
      return value
    }
  }
  return createDefaultNickName()
}

// 云函数入口函数
exports.main = async (event, context) => {
  const wxContext = cloud.getWXContext()
  const openid = wxContext.OPENID

  try {
    // 检查用户是否存在
    const { data } = await db.collection('users').where({
      _openid: openid
    }).get()

    if (data.length === 0) {
      const newUser = {
        _openid: openid,
        nickName: normalizeNickName(event.nickName),
        avatarUrl: event.avatarUrl || pickRandomLocalAvatar(),
        totalGames: 0,
        winGames: 0,
        drawGames: 0,
        totalScore: 0,
        createTime: db.serverDate(),
        updateTime: db.serverDate()
      }
      await db.collection('users').add({
        data: newUser
      })
      return {
        success: true,
        user: newUser,
        openid
      }
    }

    const nextNickName = normalizeNickName(event.nickName, data[0].nickName)
    const nextAvatarUrl = event.avatarUrl || data[0].avatarUrl || pickRandomLocalAvatar()
    if (nextNickName !== data[0].nickName || nextAvatarUrl !== data[0].avatarUrl) {
      await db.collection('users').where({
        _openid: openid
      }).update({
        data: {
          nickName: nextNickName,
          avatarUrl: nextAvatarUrl,
          updateTime: db.serverDate()
        }
      })
      data[0].nickName = nextNickName
      data[0].avatarUrl = nextAvatarUrl
    }

    return {
      success: true,
      user: data[0],
      openid
    }
  } catch (e) {
    console.error(e)
    return {
      success: false,
      error: e,
      openid
    }
  }
}

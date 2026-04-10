// 云函数入口文件
const cloud = require('wx-server-sdk')

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
})

const db = cloud.database()
const _ = db.command

const ROOM_ID_REG = /^[a-zA-Z0-9_-]{6,64}$/
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const LOCAL_AVATARS = Array.from({ length: 10 }, (_, index) => {
  if (index === 0) return '/images/avatars/avatar.png'
  return `/images/avatars/avatar${index}.png`
})

const isValidRoomId = roomId => ROOM_ID_REG.test(String(roomId || '').trim())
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

const formatDefaultRoomName = roomNo => {
  const now = new Date()
  return `${now.getMonth() + 1}月${now.getDate()}日房间${roomNo}`
}

const parseCloudErrorMessage = error => {
  const err = error || {}
  const errMsg = String(err.errMsg || err.message || '')
  if (err.errCode === -1 || errMsg.includes('system error')) {
    return '微信接口繁忙，请稍后重试'
  }
  if (err.errCode === 41030 || errMsg.includes('invalid page')) {
    return '小程序码页面路径无效'
  }
  if (err.errCode === 45009 || errMsg.includes('reach max api daily quota')) {
    return '小程序码调用次数已达上限'
  }
  if (errMsg.includes('unauthorized') || errMsg.includes('permission') || errMsg.includes('api not found')) {
    return '云函数未开通小程序码接口权限，请在 room 云函数配置中启用 wxacode.getUnlimited'
  }
  if (errMsg.includes('FUNCTIONS_TIME_LIMIT_EXCEEDED') || errMsg.includes('timed out')) {
    return '请求处理超时，请稍后重试'
  }
  return errMsg || '小程序码生成失败'
}

const getRoomById = async roomId => {
  const roomList = await db.collection('rooms').where({ _id: roomId }).limit(1).get()
  if (!roomList.data.length) {
    return null
  }
  return roomList.data[0]
}

const getCreatorActiveRoom = async (roomId, openid) => {
  if (!isValidRoomId(roomId)) {
    return { success: false, message: '房间参数无效' }
  }
  const room = await getRoomById(roomId)
  if (!room) {
    return { success: false, message: '房间不存在或已失效' }
  }
  if (room.creatorId !== openid) {
    return { success: false, message: '只有房主可以操作' }
  }
  if (room.status !== 0) {
    return { success: false, message: '房间已结束' }
  }
  return { success: true, room }
}

const endRoomByCreator = async (roomId, openid) => {
  return db.runTransaction(async transaction => {
    const roomResult = await transaction.collection('rooms').doc(roomId).get()
    const room = roomResult.data
    if (!room) {
      return { success: false, message: '房间不存在或已失效' }
    }
    if (room.creatorId !== openid) {
      return { success: false, message: '只有房主可以结束房间' }
    }
    if (room.status === 1) {
      return { success: true, alreadyEnded: true }
    }
    await transaction.collection('rooms').doc(roomId).update({
      data: {
        status: 1,
        endTime: db.serverDate(),
        updateTime: db.serverDate()
      }
    })
    for (const member of room.members || []) {
      if (String(member.userId || '').startsWith('virtual_')) {
        continue
      }
      const score = Number(member.score) || 0
      const isWin = score > 0
      const isDraw = score === 0
      await transaction.collection('users').where({ _openid: member.userId }).update({
        data: {
          totalGames: _.inc(1),
          winGames: _.inc(isWin ? 1 : 0),
          drawGames: _.inc(isDraw ? 1 : 0),
          totalScore: _.inc(score)
        }
      })
    }
    return { success: true, alreadyEnded: false }
  })
}

const leaveRoomByMember = async (roomId, openid) => {
  const room = await getRoomById(roomId)
  if (!room || room.status !== 0) {
    return { success: true, skipped: true }
  }
  if (room.creatorId === openid) {
    return { success: false, message: '房主请先结束房间' }
  }
  const isInRoom = (room.members || []).some(m => m.userId === openid)
  if (!isInRoom) {
    return { success: true, skipped: true }
  }
  const leftMembers = room.members.filter(m => m.userId !== openid)
  await db.collection('rooms').doc(roomId).update({
    data: {
      members: leftMembers,
      updateTime: db.serverDate()
    }
  })
  return { success: true }
}

const endRoomByCreatorFast = async (roomId, openid) => {
  const room = await getRoomById(roomId)
  if (!room) {
    return { success: false, message: '房间不存在或已失效' }
  }
  if (room.creatorId !== openid) {
    return { success: false, message: '只有房主可以结束房间' }
  }
  if (room.status === 1) {
    return { success: true, alreadyEnded: true }
  }
  await db.collection('rooms').doc(roomId).update({
    data: {
      status: 1,
      endTime: db.serverDate(),
      updateTime: db.serverDate()
    }
  })
  const settleTasks = (room.members || [])
    .filter(member => !String(member.userId || '').startsWith('virtual_'))
    .map(member => {
      const score = Number(member.score) || 0
      const isWin = score > 0
      const isDraw = score === 0
      return db.collection('users').where({ _openid: member.userId }).update({
        data: {
          totalGames: _.inc(1),
          winGames: _.inc(isWin ? 1 : 0),
          drawGames: _.inc(isDraw ? 1 : 0),
          totalScore: _.inc(score)
        }
      })
    })
  if (settleTasks.length > 0) {
    await Promise.all(settleTasks)
  }
  return { success: true, alreadyEnded: false }
}

// 云函数入口函数
exports.main = async (event, context) => {
  const wxContext = cloud.getWXContext()
  const openid = wxContext.OPENID

  const { action, roomId, roomName, nickName, avatarUrl, targetOpenid, virtualName, forceCreate } = event

  try {
    switch (action) {
      case 'create':
        const activeRoomList = await db.collection('rooms').where({
          status: 0,
          'members.userId': openid
        }).orderBy('createTime', 'desc').limit(1).get()
        const activeRooms = activeRoomList.data || []
        if (activeRooms.length > 0 && !forceCreate) {
          return {
            success: false,
            code: 'ACTIVE_ROOM_EXISTS',
            roomId: activeRooms[0]._id,
            message: '你已有进行中房间'
          }
        }
        if (activeRooms.length > 0 && forceCreate) {
          for (const currentRoom of activeRooms) {
            if (currentRoom.creatorId === openid) {
              const endResult = await endRoomByCreatorFast(currentRoom._id, openid)
              if (!endResult.success) {
                return endResult
              }
            } else {
              const leaveResult = await leaveRoomByMember(currentRoom._id, openid)
              if (!leaveResult.success) {
                return leaveResult
              }
            }
          }
        }
        const roomNo = String(Math.floor(1000 + Math.random() * 9000))
        const createAvatarUrl = avatarUrl || pickRandomLocalAvatar()
        const finalRoomName = String(roomName || '').trim() || formatDefaultRoomName(roomNo)
        const finalNickName = normalizeNickName(nickName)
        const createResult = await db.collection('rooms').add({
          data: {
            name: finalRoomName,
            roomNo,
            creatorId: openid,
            status: 0, // 0: active, 1: ended
            createTime: db.serverDate(),
            updateTime: db.serverDate(),
            members: [{
              userId: openid,
              nickName: finalNickName,
              avatarUrl: createAvatarUrl,
              score: 0,
              joinTime: db.serverDate()
            }]
          }
        })
        return { success: true, roomId: createResult._id, roomNo }

      case 'join':
        if (!isValidRoomId(roomId)) {
          return { success: false, message: '房间参数无效' }
        }
        const roomToJoin = await getRoomById(roomId)
        if (!roomToJoin) {
          return { success: false, message: '房间不存在或已失效' }
        }
        if (roomToJoin.status !== 0) {
          return { success: false, message: '房间已结束' }
        }
        const isMember = roomToJoin.members.some(m => m.userId === openid)
        if (!isMember) {
          const nextNickName = normalizeNickName(nickName)
          const nextAvatarUrl = avatarUrl || pickRandomLocalAvatar()
          const activeRoomList = await db.collection('rooms').where({
            status: 0,
            _id: _.neq(roomId),
            'members.userId': openid
          }).limit(1).get()
          if (activeRoomList.data.length > 0) {
            return { success: false, message: '你已在其他进行中的房间，请先结束或退出原房间' }
          }
          await db.collection('rooms').doc(roomId).update({
            data: {
              members: _.push([{
                userId: openid,
                nickName: nextNickName,
                avatarUrl: nextAvatarUrl,
                score: 0,
                joinTime: db.serverDate()
              }]),
              updateTime: db.serverDate()
            }
          })
          return { success: true }
        }
        let changed = false
        const joinedMembers = roomToJoin.members.map(member => {
          if (member.userId !== openid) {
            return member
          }
          const nextNickName = normalizeNickName(nickName, member.nickName)
          const nextAvatarUrl = avatarUrl || member.avatarUrl || pickRandomLocalAvatar()
          if ((member.nickName || '') === nextNickName && (member.avatarUrl || '') === nextAvatarUrl) {
            return member
          }
          changed = true
          return {
            ...member,
            nickName: nextNickName,
            avatarUrl: nextAvatarUrl
          }
        })
        if (changed) {
          await db.collection('rooms').doc(roomId).update({
            data: {
              members: joinedMembers,
              updateTime: db.serverDate()
            }
          })
        }
        return { success: true }

      case 'getInviteCode':
        if (!isValidRoomId(roomId)) {
          return { success: false, message: '房间参数无效' }
        }
        const roomToCode = await getRoomById(roomId)
        if (!roomToCode) {
          return { success: false, message: '房间不存在或已失效' }
        }
        if (roomToCode.status !== 0) {
          return { success: false, message: '房间已结束' }
        }
        const isRoomMember = (roomToCode.members || []).some(m => m.userId === openid)
        if (!isRoomMember) {
          return { success: false, message: '你不在该房间内' }
        }
        try {
          const miniCodeResult = await cloud.openapi.wxacode.getUnlimited({
            scene: roomId,
            page: 'pages/room/index',
            checkPath: false
          })
          const codeBuffer = miniCodeResult && (miniCodeResult.buffer || miniCodeResult)
          if (!codeBuffer || !codeBuffer.length) {
            return { success: false, message: '小程序码数据为空' }
          }
          return { success: true, codeBase64: codeBuffer.toString('base64') }
        } catch (codeError) {
          return { success: false, message: parseCloudErrorMessage(codeError), error: codeError }
        }

      case 'end':
        if (!isValidRoomId(roomId)) {
          return { success: false, message: '房间参数无效' }
        }
        return await endRoomByCreator(roomId, openid)

      case 'leave':
        if (!isValidRoomId(roomId)) {
          return { success: false, message: '房间参数无效' }
        }
        const roomToLeave = await getRoomById(roomId)
        if (!roomToLeave) {
          return { success: false, message: '房间不存在或已失效' }
        }
        if (roomToLeave.status !== 0) {
          return { success: false, message: '房间已结束' }
        }
        if (roomToLeave.creatorId === openid) {
          return { success: false, message: '房主请先结束房间' }
        }
        const isInRoom = (roomToLeave.members || []).some(m => m.userId === openid)
        if (!isInRoom) {
          return { success: false, message: '你已不在该房间内' }
        }
        const leftMembers = roomToLeave.members.filter(m => m.userId !== openid)
        await db.collection('rooms').doc(roomId).update({
          data: {
            members: leftMembers,
            updateTime: db.serverDate()
          }
        })
        return { success: true }

      case 'kick':
        const roomToKick = await db.collection('rooms').doc(roomId).get()
        if (roomToKick.data.creatorId !== openid) {
          return { success: false, message: '只有房主可以踢人' }
        }
        const updatedMembers = roomToKick.data.members.filter(m => m.userId !== targetOpenid)
        await db.collection('rooms').doc(roomId).update({
          data: {
            members: updatedMembers,
            updateTime: db.serverDate()
          }
        })
        return { success: true }
        
      case 'clear':
        const clearCheck = await getCreatorActiveRoom(roomId, openid)
        if (!clearCheck.success) {
          if (clearCheck.message === '只有房主可以操作') {
            return { success: false, message: '只有房主可以清空记录' }
          }
          return clearCheck
        }
        const roomToClear = clearCheck.room
        const resetMembers = roomToClear.members.map(m => ({ ...m, score: 0 }))
        await db.collection('rooms').doc(roomId).update({
          data: {
            members: resetMembers,
            updateTime: db.serverDate()
          }
        })
        
        await db.collection('records').where({
          roomId: roomId
        }).remove()
        
        return { success: true }

      case 'get':
        const roomData = await db.collection('rooms').doc(roomId).get()
        return { success: true, data: roomData.data }

      case 'rename':
        const renameCheck = await getCreatorActiveRoom(roomId, openid)
        if (!renameCheck.success) {
          if (renameCheck.message === '只有房主可以操作') {
            return { success: false, message: '只有房主可以修改房间名' }
          }
          return renameCheck
        }
        const roomToRename = renameCheck.room
        if (roomToRename.creatorId !== openid) {
          return { success: false, message: '只有房主可以修改房间名' }
        }
        await db.collection('rooms').doc(roomId).update({
          data: {
            name: roomName,
            updateTime: db.serverDate()
          }
        })
        return { success: true }

      case 'syncMemberProfile':
        const roomToSync = await db.collection('rooms').doc(roomId).get()
        const targetMember = (roomToSync.data.members || []).find(m => m.userId === openid)
        if (!targetMember) {
          return { success: false, message: '不在房间内' }
        }
        const syncNickName = normalizeNickName(nickName, targetMember.nickName)
        const syncAvatarUrl = avatarUrl || targetMember.avatarUrl || pickRandomLocalAvatar()
        let updated = false
        const syncMembers = roomToSync.data.members.map(member => {
          if (member.userId !== openid) {
            return member
          }
          if ((member.nickName || '') === syncNickName && (member.avatarUrl || '') === syncAvatarUrl) {
            return member
          }
          updated = true
          return {
            ...member,
            nickName: syncNickName,
            avatarUrl: syncAvatarUrl
          }
        })
        if (!updated) {
          return { success: true }
        }
        await db.collection('rooms').doc(roomId).update({
          data: {
            members: syncMembers,
            updateTime: db.serverDate()
          }
        })
        return { success: true }

      case 'addVirtualMember':
        const addVirtualCheck = await getCreatorActiveRoom(roomId, openid)
        if (!addVirtualCheck.success) {
          if (addVirtualCheck.message === '只有房主可以操作') {
            return { success: false, message: '只有房主可以添加虚拟成员' }
          }
          return addVirtualCheck
        }
        const roomToAddVirtual = addVirtualCheck.room
        if (roomToAddVirtual.creatorId !== openid) {
          return { success: false, message: '只有房主可以添加虚拟成员' }
        }
        const virtualId = `virtual_${Date.now()}_${Math.floor(Math.random() * 1000)}`
        const virtualAvatarUrl = pickRandomLocalAvatar()
        
        await db.collection('rooms').doc(roomId).update({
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
        })
        return { success: true }

      default:
        return { success: false, message: '未知的 action' }
    }
  } catch (e) {
    console.error(e)
    return { success: false, message: parseCloudErrorMessage(e), error: e }
  }
}

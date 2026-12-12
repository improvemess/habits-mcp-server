/** The overview of a returning user: friends with the habits they share, and "Advanced". */
export const CLIENT_OVERVIEW = String.raw`
  function habitsOf(friendshipId) {
    return state.shares.filter(function (s) { return s.friend && s.friend.friendshipId === friendshipId; });
  }

  function habitName(share) {
    return share.name || share.label || T.unreadableHabit;
  }

  function habitNote(share) {
    var notes = { revoked: T.revoked, 'stale-key': T.staleKey, error: T.cannotRead, ended: T.ended };
    return notes[share.status] || '';
  }

  // Removing cannot be undone: the button turns into the question.
  function confirmable(label, question, confirmLabel, onConfirm) {
    var box = element('div', 'confirm');
    function ask() {
      box.textContent = '';
      var prompt = element('p', 'small', question);
      prompt.tabIndex = -1;
      box.appendChild(prompt);
      box.appendChild(button(confirmLabel, 'danger inline', onConfirm));
      box.appendChild(button(T.keep, 'text inline', function () { reset(); box.firstChild.focus(); }));
      box.parentNode.className = 'asking';
      prompt.focus();
    }
    function reset() {
      box.textContent = '';
      box.appendChild(button(label, 'text inline', ask));
      if (box.parentNode) { box.parentNode.className = ''; }
    }
    reset();
    return box;
  }

  function habitList(shares) {
    var list = element('ul', 'list');
    if (shares.length === 0) { list.appendChild(element('li', 'muted', T.noHabits)); }
    shares.forEach(function (share) {
      var item = element('li', '');
      var info = element('span', 'grow');
      info.appendChild(element('span', 'value', habitName(share)));
      var note = habitNote(share);
      if (note !== '') { info.appendChild(element('span', 'chip', note)); }
      item.appendChild(info);
      var holder = element('span', '');
      holder.appendChild(confirmable(T.remove, fill(T.removeHabitAsk, { name: habitName(share) }), T.remove, function () {
        api('DELETE', '/shares/api/shares/' + encodeURIComponent(share.shareId)).then(function (r) {
          if (r.status === 401) { expired(); return; }
          if (!r.ok) { say(message(r, T.failed), true); return; }
          say(fill(T.removed, { name: habitName(share) }), false);
          loadShares();
        });
      }));
      item.appendChild(holder);
      list.appendChild(item);
    });
    return list;
  }

  function friendCard(friend) {
    var name = friend.displayName || T.friendWithoutName;
    var card = element('div', 'card');
    var head = element('div', 'friend');
    head.appendChild(avatar(name, friend.friendshipId));
    head.appendChild(element('h3', 'card-title', name));
    if (friend.pinned) { head.appendChild(element('span', friend.checked ? 'chip ok' : 'chip', friend.checked ? T.checked : T.notChecked)); }
    card.appendChild(head);
    if (friend.verification) {
      card.appendChild(button(friend.verification.status === 'digits' ? T.compareNumberTitle : T.compare, '', function () { state.comparing = friend.friendshipId; say('', false); render(); }));
    }
    if (!friend.pinned) { card.appendChild(element('div', 'banner warn', T.notPinned)); }
    card.appendChild(habitList(habitsOf(friend.friendshipId)));
    var holder = element('div', '');
    holder.appendChild(confirmable(T.removeFriend, fill(T.removeFriendAsk, { name: name }), T.removeFriend, function () {
      api('POST', '/shares/api/friend/remove', { serverBaseUrl: friend.serverBaseUrl, friendshipId: friend.friendshipId }).then(function (r) {
        if (r.status === 401) { expired(); return; }
        if (!r.ok) { say(message(r, T.failed), true); return; }
        say(T.friendRemoved, false);
        tick().then(loadShares);
      });
    }));
    card.appendChild(holder);
    return card;
  }

  // Habits without a friend in the list: the friend's server did not answer, they come from an old
  // invite link, or the friend is unknown.
  function otherCard(title, shares) {
    var card = element('div', 'card');
    card.appendChild(element('h3', 'card-title', title));
    card.appendChild(habitList(shares));
    return card;
  }

  function renderOverview() {
    var box = $('friends');
    box.textContent = '';
    var known = {};
    state.overview.friends.forEach(function (friend) {
      known[friend.friendshipId] = true;
      box.appendChild(friendCard(friend));
    });
    var groups = {};
    var titles = [];
    state.shares.forEach(function (share) {
      if (share.friend && known[share.friend.friendshipId]) { return; }
      var title = share.invite ? T.inviteHabits : T.otherHabits;
      if (share.friend) { title = share.friend.name || T.friendWithoutName; }
      var key = share.friend ? share.friend.friendshipId : title;
      if (!groups[key]) { groups[key] = { title: title, shares: [] }; titles.push(key); }
      groups[key].shares.push(share);
    });
    titles.forEach(function (key) { box.appendChild(otherCard(groups[key].title, groups[key].shares)); });
    $('no-friends').hidden = box.childNodes.length > 0;
  }

  function renderIdentities() {
    var list = $('identities');
    list.textContent = '';
    state.overview.identities.forEach(function (identity) {
      var item = element('li', '');
      item.appendChild(element('span', 'grow', fill(T.identity, { name: identity.displayName, server: identity.serverBaseUrl })));
      item.appendChild(element('code', 'digits wide', identity.fingerprint));
      list.appendChild(item);
    });
    $('no-identities').hidden = state.overview.identities.length > 0;
  }

  function setUpAdvanced() {
    $('delete-ack').addEventListener('change', function () {
      $('delete-button').disabled = !$('delete-ack').checked;
    });
    $('delete-form').addEventListener('submit', function (event) {
      event.preventDefault();
      if (!$('delete-ack').checked) { return; }
      $('delete-button').disabled = true;
      say(T.deleting, false);
      api('DELETE', '/shares/api/blob', { confirm: true }).then(function (r) {
        $('delete-ack').checked = false;
        if (!r.ok) { say(message(r, T.failed), true); return; }
        var notes = r.data && Array.isArray(r.data.notes) ? r.data.notes.join(' ') : '';
        signedOut();
        say(T.deleted + ' ' + notes, false);
      });
    });
    $('logout').addEventListener('click', function () {
      api('POST', '/shares/api/logout', {}).then(function (r) {
        if (!r.ok && r.status !== 401) { say(message(r, T.failed), true); return; }
        signedOut();
        say(T.signedOut, false);
      });
    });
  }
`;

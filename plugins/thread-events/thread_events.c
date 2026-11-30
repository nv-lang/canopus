#include <json-c/json.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { INPUT_LIMIT = 256 * 1024, MESSAGE_LIMIT = 20000 };

static const char descriptor[] =
    "{\"version\":1,\"plugin_id\":\"thread-events\",\"commands\":["
    "{\"id\":\"automation-due\",\"description\":\"Start a thread for an automation run\","
    "\"thread_actions\":[\"spawn\",\"new-worktree\"],\"arguments\":[{\"name\":\"event\",\"type\":\"object\",\"required\":true}]},"
    "{\"id\":\"workflow-call\",\"description\":\"Start a worker owned by the workflow origin\","
    "\"thread_actions\":[\"spawn\"],\"arguments\":[{\"name\":\"event\",\"type\":\"object\",\"required\":true}]},"
    "{\"id\":\"github-item\",\"description\":\"Start work on a GitHub issue or review a pull request\","
    "\"thread_actions\":[\"spawn\",\"new-worktree\"],\"arguments\":[{\"name\":\"event\",\"type\":\"object\",\"required\":true}]},"
    "{\"id\":\"conductor-fork\",\"description\":\"Fork a selected event into a new worktree\","
    "\"thread_actions\":[\"fork\",\"new-worktree\"],\"arguments\":[{\"name\":\"event\",\"type\":\"object\",\"required\":true}]}]}";

static json_object *member(json_object *object, const char *key, enum json_type type) {
    json_object *value;
    if (!json_object_is_type(object, json_type_object) ||
        !json_object_object_get_ex(object, key, &value) || !json_object_is_type(value, type)) {
        return NULL;
    }
    return value;
}

static bool fields(json_object *object, const char *const *allowed) {
    if (!json_object_is_type(object, json_type_object)) return false;
    json_object_object_foreach(object, key, value) {
        (void)value;
        size_t index = 0;
        while (allowed[index] && strcmp(key, allowed[index]) != 0) ++index;
        if (!allowed[index]) return false;
    }
    return true;
}

static const char *string(json_object *object, const char *key, size_t limit, bool empty_ok) {
    json_object *value = member(object, key, json_type_string);
    if (!value) return NULL;
    const char *text = json_object_get_string(value);
    size_t length = strlen(text);
    if (length != (size_t)json_object_get_string_len(value) || length > limit) return NULL;
    if (!empty_ok && strspn(text, " \t\r\n") == length) return NULL;
    return text;
}

static bool identifier(const char *text, size_t length, bool dots) {
    if (!length || (dots && ((length == 1 && text[0] == '.') ||
        (length == 2 && text[0] == '.' && text[1] == '.')))) return false;
    for (size_t index = 0; index < length; ++index) {
        unsigned char ch = text[index];
        if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
            (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' || (dots && ch == '.'))) return false;
    }
    return true;
}

static const char *key(json_object *event, const char *field) {
    const char *text = string(event, field, 60, false);
    return text && identifier(text, strlen(text), false) ? text : NULL;
}

static void set_string(json_object *object, const char *key, const char *value) {
    json_object_object_add(object, key, json_object_new_string(value));
}

static const char *environment(json_object *event) {
    if (!json_object_object_get_ex(event, "environment", NULL)) return "reuse";
    const char *value = string(event, "environment", 20, false);
    return value && (strcmp(value, "reuse") == 0 || strcmp(value, "new-worktree") == 0) ? value : NULL;
}

static json_object *spawn(const char *request, const char *title, const char *prompt,
                          const char *placement, bool lifecycle) {
    json_object *action = json_object_new_object();
    set_string(action, "operation", "spawn");
    set_string(action, "environment", placement);
    set_string(action, "request_id", request);
    set_string(action, "title", title);
    set_string(action, "prompt", prompt);
    json_object_object_add(action, "own_lifecycle", json_object_new_boolean(lifecycle));
    return action;
}

static json_object *automation(json_object *event) {
    if (!fields(event, (const char *[]){"automation_id", "run_id", "name", "prompt", "environment", NULL})) return NULL;
    const char *automation_id = key(event, "automation_id");
    const char *run = key(event, "run_id");
    const char *name = string(event, "name", 400, false);
    const char *text = string(event, "prompt", MESSAGE_LIMIT, false);
    const char *placement = environment(event);
    if (!automation_id || !run || !name || !text || !placement) return NULL;

    char request[122], prompt[MESSAGE_LIMIT + 90];
    snprintf(request, sizeof(request), "%s/%s", automation_id, run);
    snprintf(prompt, sizeof(prompt), "[automation due:%s]\n\n%s", automation_id, text);
    return spawn(request, name, prompt, placement, false);
}

static json_object *workflow(json_object *event) {
    if (!fields(event, (const char *[]){"run_id", "call_id", "title", "prompt", NULL})) return NULL;
    const char *run = key(event, "run_id");
    const char *call = key(event, "call_id");
    const char *title = string(event, "title", 400, false);
    const char *prompt = string(event, "prompt", MESSAGE_LIMIT, false);
    if (!run || !call || !title || !prompt) return NULL;

    char request[122];
    snprintf(request, sizeof(request), "%s/%s", run, call);
    return spawn(request, title, prompt, "reuse", true);
}

static void shorten_title(char *title) {
    unsigned int length = 0;
    for (char *at = title; *at; ++at) {
        if (((unsigned char)*at & 0xC0) == 0x80) continue;
        if (++length > 120) {
            *at = '\0';
            return;
        }
    }
}

static json_object *github(json_object *event) {
    if (!fields(event, (const char *[]){"event_id", "repository", "kind", "number", "title", "body", "environment", NULL})) return NULL;
    const char *delivery = key(event, "event_id");
    const char *repository = string(event, "repository", 201, false);
    const char *kind = string(event, "kind", 12, false);
    const char *title = string(event, "title", 400, false);
    const char *body = string(event, "body", MESSAGE_LIMIT, true);
    int64_t number = json_object_get_int64(member(event, "number", json_type_int));
    const char *placement = environment(event);
    if (!delivery || !repository || !kind || !title || !body || !placement || number <= 0 || number > INT32_MAX) return NULL;
    const char *slash = strchr(repository, '/');
    if (!slash || (size_t)(slash - repository) > 100 || strlen(slash + 1) > 100 ||
        !identifier(repository, (size_t)(slash - repository), true) ||
        !identifier(slash + 1, strlen(slash + 1), true)) return NULL;
    const bool issue = strcmp(kind, "issue") == 0;
    if (!issue && strcmp(kind, "pull-request") != 0) return NULL;

    const char *task = issue ? "Work on this GitHub issue." :
        "Review this GitHub pull request and report findings with file and line references.";
    char subject[640], prompt[MESSAGE_LIMIT + 1100];
    snprintf(subject, sizeof(subject), "%s#%lld: %s", repository, (long long)number, title);
    snprintf(prompt, sizeof(prompt), "%s\n\n%s\nhttps://github.com/%s/%s/%lld\n\nGitHub item description:\n%s",
        task, subject, repository, issue ? "issues" : "pull", (long long)number, body);
    shorten_title(subject);
    return spawn(delivery, subject, prompt, placement, false);
}

static json_object *conductor(json_object *event) {
    if (!fields(event, (const char *[]){"action_id", "source_seq_end", "title", NULL})) return NULL;
    const char *request = key(event, "action_id");
    const char *title = string(event, "title", 400, false);
    int64_t seq = json_object_get_int64(member(event, "source_seq_end", json_type_int));
    if (!request || seq <= 0 || seq > INT32_MAX ||
        (json_object_object_get_ex(event, "title", NULL) && !title)) return NULL;

    json_object *action = json_object_new_object();
    set_string(action, "operation", "fork");
    set_string(action, "environment", "new-worktree");
    set_string(action, "request_id", request);
    json_object_object_add(action, "source_seq_end", json_object_new_int64(seq));
    if (title) set_string(action, "title", title);
    return action;
}

static json_object *read_request(void) {
    static char input[INPUT_LIMIT + 1];
    size_t length = fread(input, 1, sizeof(input), stdin);
    if (ferror(stdin) || length > INPUT_LIMIT) return NULL;
    json_tokener *parser = json_tokener_new();
    if (!parser) return NULL;
    json_tokener_set_flags(parser, JSON_TOKENER_STRICT | JSON_TOKENER_VALIDATE_UTF8);
    json_object *body = json_tokener_parse_ex(parser, input, (int)length);
    if (json_tokener_get_error(parser) != json_tokener_success) {
        json_object_put(body);
        body = NULL;
    }
    json_tokener_free(parser);
    return body;
}

static json_object *translate(json_object *request) {
    if (json_object_get_int64(member(request, "version", json_type_int)) != 1) return NULL;
    const char *name = string(request, "command", 40, false);
    json_object *args = member(request, "arguments", json_type_object);
    json_object *event = member(args, "event", json_type_object);
    if (!name || !event || !fields(args, (const char *[]){"event", NULL})) return NULL;

    if (strcmp(name, "automation-due") == 0) return automation(event);
    if (strcmp(name, "workflow-call") == 0) return workflow(event);
    if (strcmp(name, "github-item") == 0) return github(event);
    if (strcmp(name, "conductor-fork") == 0) return conductor(event);
    return NULL;
}

int main(int argc, char **argv) {
    if (argc != 3 || strcmp(argv[2], "--json") != 0) return 2;
    if (strcmp(argv[1], "describe") == 0) return puts(descriptor) == EOF;
    if (strcmp(argv[1], "invoke") != 0) return 2;

    json_object *request = read_request();
    json_object *action = translate(request);
    json_object_put(request);
    json_object *reply = json_object_new_object();
    if (action) {
        json_object *result = json_object_new_object();
        json_object_object_add(result, "thread_action", action);
        json_object_object_add(reply, "result", result);
    } else {
        set_string(reply, "error", "invalid thread event for this command");
    }
    int output = puts(json_object_to_json_string_ext(reply, JSON_C_TO_STRING_PLAIN));
    json_object_put(reply);
    return output == EOF;
}

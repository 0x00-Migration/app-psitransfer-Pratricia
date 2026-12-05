<!--
# Clipboard Component
Copies a string into the clipboard

## Props
* value: String

## Slots
* default: Replaces inner content
* text:    Replaces the text
-->

<template lang="pug">
  span(@click.stop='copy()', style='cursor: pointer')
    slot(:state='state')
      icon.fa-fw(name="copy", v-if="state==='pristine'")
      icon.fa-fw(name="check", v-if="state==='copied'")
      icon.fa-fw(name="exclamation-triangle", v-if="state==='error'")
      slot(name='text')  {{ $root.lang.clipboard }}
</template>


<script type="text/babel">
  import 'vue-awesome/icons/check';
  import 'vue-awesome/icons/copy';
  import 'vue-awesome/icons/exclamation-triangle';

  export default {
    name: "Clipboard",
    props: {
      value: {
        type: String,
        required: true
      }
    },
    data() {
      return {
        state: 'pristine' // copied, error
      };
    },
    methods: {
      async copy() {
        let success = false;
        // Dopame supports navigator.clipboard; document.execCommand is not
        // required there, so try it first and keep the old path as fallback.
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(this.value);
            success = true;
          }
        } catch(e) {
          success = false;
        }

        if (!success) {
          let el = document.createElement('textarea');
          Object.assign(el.style, {
            position: 'absolute',
            left: '-200%'
          });
          el.value = this.value;
          document.body.appendChild(el);
          try {
            el.select();
            success = document.execCommand('copy');
          }
          catch(e) {
            console.error(e);
          }
          document.body.removeChild(el);
        }
        this.state = success ? 'copied' : 'error';
        this.$emit('change', this.state);
      }
    }
  };
</script>
